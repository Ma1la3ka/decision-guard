import { kvs } from '@forge/kvs';
import { createHash } from 'crypto';
import { listAllDecisions, removeDecision } from './decisions';

// Generic decisions any software team would recognise.
export const SAMPLE = [
  'All customer personal data must be stored and processed only in EU-region hosting. It must never be sent to analytics or other vendors outside the EU, because of GDPR.',
  'Postgres is the only datastore for order and payment records. No document databases for them, because we need ACID transactions and audit trails.',
  'Login uses an authenticator app only. SMS-based login and SMS one-time codes are banned because of SIM-swap fraud risk.',
  'Production deploys happen on Tuesdays and Thursdays only. No Friday deploys, after the last Friday incident.',
  'Access tokens expire after 15 minutes. Refresh tokens are issued only to devices marked as trusted.',
  'API keys and secrets must never be committed to the repository or written to logs. They live in the secrets manager only.',
  'Mobile apps never cache account balances on the device. Balances are shown only from a live API response and cleared when the app goes to the background.',
  'Card payments are excluded from the first release, to avoid PCI compliance scope and chargeback risk.',
  'We use webhooks instead of polling for status updates, because polling hit rate limits and drained mobile batteries.',
  'Every new third-party SDK needs a security review first. No SDK may collect personal data without written approval.',
];

export const TRY_COMMENTS = [
  "Let's send user phone numbers to a US analytics SDK for event tracking.",
  "Let's add SMS one-time-code login so signup is faster.",
  "Let's store the account balance in local storage so the app opens faster.",
  "Let's use MongoDB for the order history.",
  "Let's ship the hotfix on Friday afternoon.",
];

const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

export async function loadSample() {
  const now = new Date().toISOString();
  let added = 0;
  for (let i = 0; i < SAMPLE.length; i++) {
    const key = `dec:sample:${i + 1}`;
    if (await kvs.get(key)) continue;
    await kvs.set(key, {
      key,
      source: { type: 'sample', id: String(i + 1), title: 'Sample workspace' },
      text: SAMPLE[i],
      textHash: hash(SAMPLE[i]),
      score: 1,
      reasons: ['sample'],
      origin: 'sample',
      status: 'confirmed',
      createdAt: now,
      updatedAt: now,
    });
    added++;
  }
  return { added, total: SAMPLE.length };
}

// Removes the sample decisions together with their vectors and any alerts they raised.
export async function clearSample() {
  const all = await listAllDecisions();
  let removed = 0;
  for (const d of all) {
    if (d.origin === 'sample') {
      await removeDecision(d.key);
      removed++;
    }
  }
  return { removed };
}