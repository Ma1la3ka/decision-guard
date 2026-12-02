# decision-guard

Teams make decisions in Jira comments and Confluence pages ("no SMS login, because of cost"), and months later
someone proposes the opposite. decision-guard reads those places, remembers the decisions, and warns at the moment
new work contradicts one, quoting the original words. It is a Forge app for Jira and Confluence.

[Demo video: ADD LINK] | [Install link: ADD LINK]

## What it does

- **Captures decisions automatically** from comments, ticket descriptions and Confluence pages. An AI extractor finds
  them; keyword rules take over if the AI is unavailable. Nothing is trusted until a person clicks Accept.
- **Warns on conflicts.** When a new ticket or comment appears, it is compared with stored decisions by meaning
  (embeddings plus keywords), and an AI judge decides. A red "Possible conflict" shows the exact quote from the work and
  from the decision. A grey "Related decision" is a quiet reminder when the match is less clear.
- **Respects permissions.** A decision is shown only to people who can open its source. Others see an alert saying a
  decision exists in a source they cannot access.
- **Decision register** page lists every captured decision, with Accept / Dismiss.
- **Stays current.** Edited comments are re-read, and deleted comments remove their decisions and alerts.
- **Works without AI.** If both AI providers are down or the daily limit is reached, it falls back to keyword rules
  and says "Rules mode" on the register.

## Try it

1. Open **Apps → Decision register** and click **Load sample workspace** (10 generic decisions).
2. On any Jira issue, add: `Let's add SMS one-time-code login so signup is faster.`
3. Within about 30 seconds the decision-guard panel on that issue shows a conflict with the quote that bans it.
4. Click **Remove sample decisions** when done.

On a site with real content, the first panel load starts a scan of existing issues and pages. You can also run it
from the panel with **Scan existing issues and pages**.

## How it works

Jira/Confluence event -> trigger -> queue -> consumer -> (1) AI extraction, rules as fallback -> decision store ->
(2) embeddings + keyword shortlist -> AI judge with verified quotes -> alert -> issue panel.

- Forge triggers, queues, and key-value storage; UI Kit for the panel and register.
- Judge and extractor: Gemini, with Groq as failover, then keyword rules. Every quote the model returns must appear
  verbatim in the source text, or the finding is dropped.
- Embeddings: `gemini-embedding-001`, cached per decision.
- Caching by content hash, a per-site daily AI cap, per-request timeouts, and a time budget on every job.

## Permissions and data

- Scopes: `read:jira-work`, `read:confluence-content.summary`, `read:page:confluence`, `storage:app`. The app only reads;
  it never writes to Jira or Confluence.
- Egress: `generativelanguage.googleapis.com` (Gemini) and `api.groq.com` (Groq).
- **Text from comments, descriptions and pages is sent to those AI providers.** On the free tiers they may use submitted
  text to improve their models. We have only run the app on synthetic data. Do not install it on a site with real
  confidential content unless you accept that.

## Evaluation (honest numbers)

We generated two synthetic datasets (about 55 tickets, 200 comments, 7 pages each, with planted decisions, conflicts and
near-miss tickets that should NOT alert). The first dataset was used while building. The second ("fresh", a fictional
hospital network) was written by a separate AI chat from a prompt, and we did not read its answer key before the first run.

| Run | Decisions captured | Conflicts found | Near-miss false alerts | Other alerts |
|---|---|---|---|---|
| First contact, earlier dataset, live capture only | 1 of 24 | 0 of 5 | - | - |
| Fresh dataset A: live, AI hit its daily limit partway | 21 of 22 | 6 of 8 | 3 of 8 | 7 |
| Fresh dataset B: after the scan and ticket re-check | 22 of 22 | 7 of 8 | 5 of 8 | 14 |
| Fresh dataset C: stricter judge, red alerts only | 22 of 22 | 6 of 8 | 1 of 8 | 7 |

What we learned:
- The first dataset exposed that live capture used keyword rules only, which did not generalise. Fix: AI-first capture.
- Run A showed the AI path works, but a free tier runs out quickly. Fix: a daily cap with a visible rules mode.
- Audit of A's extra alerts: 0 real, 1 arguable, 6 false. The judge was too eager (it flagged missing evidence and
  stretched a decision's scope). Fix: a stricter judge prompt, and a separate grey "Related" level.
- Audit of C's 7 extra alerts: 4 real conflicts the labels did not list, 2 arguable, 1 false.

Limits of these numbers: the data is AI-generated; the judge was changed after seeing runs A and B, so C is a
development result, not an untouched holdout; part of run C used the Groq fallback and 14 checks fell back to rules; one
person made the audit verdicts.

## Known limits

- The conflict check reads at most 99 stored decisions (roadmap: an indexed lookup).
- Free-tier AI quotas. The app caps AI calls per site per day (default 150) and then runs in rules mode.
- Edited ticket descriptions are not re-checked, and deleted Confluence pages are cleaned up by the next scan (deleting
  them live needs a write scope we chose not to request).
- A conflict needs its decision captured first, so a brand-new site starts quiet until a scan has run.

## Roadmap

Use Accept/Dismiss feedback to quiet the judge per team; an indexed decision lookup; a Rovo agent that answers
"what did we decide about X, and where?" from the register.

## Development

`forge deploy`, then `forge install`. Variables: `GEMINI_API_KEY`, `GROQ_API_KEY` (encrypted), `LLM_MODEL`,
`LLM_FALLBACK_MODELS`, `LLM_MODEL_LIMITS`, `LLM_DAILY_CAP`. Engine code is plain JavaScript under `src/engine`.
