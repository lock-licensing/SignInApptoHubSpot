/**
 * SignInApp -> HubSpot Marketing integration (polling version)
 *
 * SignInApp's Client API is pull-only (no outbound webhooks), so this Worker
 * runs on a Cron Trigger, asks "what check-ins happened since I last polled",
 * and pushes any new marketing opt-ins to HubSpot.
 *
 * Setup:
 *   npm create cloudflare@latest signinapp-hubspot-worker
 *   (replace generated src/index.js with this file)
 *
 *   npx wrangler kv namespace create SIGNINAPP_STATE
 *   -> add the returned binding to wrangler.toml, e.g.:
 *        kv_namespaces = [
 *          { binding = "SIGNINAPP_STATE", id = "<id from above>" }
 *        ]
 *
 *   -> add a cron trigger to wrangler.toml, e.g. every 10 minutes:
 *        [triggers]
 *        crons = ["*\/10 * * * *"]
 *
 *   npx wrangler secret put SIGNINAPP_CLIENT_KEY
 *   npx wrangler secret put SIGNINAPP_SECRET_KEY
 *   npx wrangler secret put HUBSPOT_PRIVATE_APP_TOKEN
 *   npx wrangler secret put HUBSPOT_SUBSCRIPTION_TYPE_ID
 *
 *   Also set (as a plain var in wrangler.toml, not a secret -- it's not sensitive):
 *        SIGNINAPP_SITE_ID = "78846"
 *
 *   npx wrangler deploy
 *
 * IMPORTANT: update MARKETING_QUESTION_LABEL below to match the exact wording
 * of your consent question as configured in SignInApp's form builder --
 * that's the literal key it appears under in `additional_fields`.
 */

const SIGNINAPP_BASE_URL = 'https://backend.signinapp.com/client-api/v1';
const MARKETING_QUESTION_LABEL = 'Stay in the loop! Get invites to events, new studio launches, availability, shoots and what’s happening at ColourWorks.';

export default {
  // Runs on the schedule defined in wrangler.toml's [triggers] crons
  async scheduled(event, env, ctx) {
    ctx.waitUntil(pollAndSync(env));
  },

  // Optional: hit this manually to trigger a poll on demand for testing
  async fetch(request, env) {
    if (new URL(request.url).pathname === '/poll-now') {
      const result = await pollAndSync(env);
      return new Response(JSON.stringify(result), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('Not found', { status: 404 });
  },
};

async function pollAndSync(env) {
  const now = new Date();
  const lastPolled = await env.SIGNINAPP_STATE.get('last_polled_at');
  const dateFrom = lastPolled || new Date(now.getTime() - 15 * 60 * 1000).toISOString(); // default: last 15 min on first run
  const dateTo = now.toISOString();

  const authHeader = 'Basic ' + btoa(`${env.SIGNINAPP_CLIENT_KEY}:${env.SIGNINAPP_SECRET_KEY}`);

  let url =
    `${SIGNINAPP_BASE_URL}/sites/${env.SIGNINAPP_SITE_ID}/history` +
    `?date_from=${encodeURIComponent(dateFrom)}&date_to=${encodeURIComponent(dateTo)}`;

  let processed = 0;
  let errors = 0;

  while (url) {
    const response = await fetch(url, {
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`SignInApp history request failed: ${response.status}`);
    }

    const body = await response.json();

    for (const visitor of body.data) {
      try {
        const visitorData = extractVisitorData(visitor);
        if (!visitorData.hasMarketingConsent || !visitorData.email) continue;

        await upsertHubspotContact(visitorData, env);
        await recordMarketingConsent(visitorData.email, visitor.in_datetime, env);
        processed++;
      } catch (err) {
        console.error(`Failed to sync visitor ${visitor.id}:`, err.message);
        errors++;
      }
    }

    url = body.links?.next || null;
  }

  await env.SIGNINAPP_STATE.put('last_polled_at', dateTo);

  return { processed, errors, dateFrom, dateTo };
}

// --- Pull Name, Company, Email, and the marketing consent answer out of a history record ---
function extractVisitorData(visitor) {
  const fullName = visitor.name || visitor.personal_fields?.name || '';
  const [first_name, ...rest] = fullName.trim().split(/\s+/);
  const last_name = rest.join(' ') || undefined;

  const email = visitor.personal_fields?.email || findAdditionalField(visitor, 'email');
  const company = findAdditionalField(visitor, 'company');

  const consentAnswer = visitor.additional_fields?.[MARKETING_QUESTION_LABEL];
  const hasMarketingConsent = isYes(consentAnswer);

  return { first_name, last_name, email, company, hasMarketingConsent };
}

// Case-insensitive partial match against additional_fields keys, for fields
// like "Invite Email" or "Company Name" that may not match exactly.
function findAdditionalField(visitor, keyword) {
  const fields = visitor.additional_fields || {};
  const match = Object.keys(fields).find((k) => k.toLowerCase().includes(keyword));
  return match ? fields[match] : undefined;
}

function isYes(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.trim().toLowerCase() === 'yes, keep me in the loop by email';
  return false;
}

// --- Create or update the contact in HubSpot ---
async function upsertHubspotContact({ first_name, last_name, email, company }, env) {
  const response = await fetch(
    `https://api.hubapi.com/crm/v3/objects/contacts/${encodeURIComponent(email)}?idProperty=email`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${env.HUBSPOT_PRIVATE_APP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        properties: {
          email,
          firstname: first_name,
          lastname: last_name,
          company: company || undefined,
        },
      }),
    }
  );

  if (response.status === 404) {
    const createResp = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.HUBSPOT_PRIVATE_APP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        properties: { email, firstname: first_name, lastname: last_name, company },
      }),
    });
    if (!createResp.ok) throw new Error(`HubSpot create failed: ${createResp.status}`);
    return createResp.json();
  }

  if (!response.ok) throw new Error(`HubSpot upsert failed: ${response.status}`);
  return response.json();
}

// --- Record marketing consent as an explicit, auditable opt-in ---
async function recordMarketingConsent(email, consentedAt, env) {
  const response = await fetch(
    'https://api.hubapi.com/communication-preferences/v3/subscriptions',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.HUBSPOT_PRIVATE_APP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        emailAddress: email,
        subscriptionId: env.HUBSPOT_SUBSCRIPTION_TYPE_ID,
        legalBasis: 'CONSENT_WITH_NOTICE',
        legalBasisExplanation: 'Visitor opted in to marketing communications during sign-in check-in.',
        optState: 'OPT_IN',
        timestamp: consentedAt || new Date().toISOString(),
      }),
    }
  );

  if (!response.ok) {
    throw new Error(`HubSpot consent recording failed: ${response.status}`);
  }
}
