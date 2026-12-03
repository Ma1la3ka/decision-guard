# Privacy Policy: decision-guard

Last updated: 3 December 2026

decision-guard is an Atlassian Forge app for Jira and Confluence, built for the Atlassian Codegeist 2026 hackathon. It remembers team decisions and warns you when new work contradicts one. This policy explains what the app reads, what it stores, and who receives it.

Contact: rajiabdmalik@gmail.com

## What the app reads

When it is installed, the app reads text from the Jira and Confluence content it is allowed to access:

- Jira issue titles and descriptions
- Jira comments
- Confluence page titles and body text

It reads this content when it is created or edited, and when someone runs a scan from the app.

## What the app stores

The app stores data in Atlassian's Forge hosted storage, inside your Atlassian site. It does not run its own database or server. The stored data is:

- **Decisions:** a short summary of each detected decision, the exact quote from the source text, and a link or reference to the source issue, comment or page.
- **Alerts:** a record that a new issue or comment may conflict with a stored decision, with the supporting quote.
- **Feedback:** whether a user accepted or dismissed a decision, or marked an alert as valid or not a conflict.
- **Cached vectors and hashes:** numeric embeddings of decision text and content hashes, used to find related decisions quickly and avoid repeat processing.
- **Counters and settings:** daily AI-call counts and similar operational values.

Because decisions quote text that people wrote, stored data can contain personal information that appears in that text. This data is kept until the source content is deleted or edited so the decision no longer applies, a user dismisses it, or you ask for it to be removed.

## Who receives your content

To detect decisions and check for conflicts, the app sends excerpts of issue, comment and page text to third-party AI services:

- **Google (Gemini API):** text extraction, conflict judging and embeddings.
- **Groq:** used as a fallback model when the first service is unavailable or at its limit.

The app is currently running on free-tier access to these services. Providers may apply their own terms to free-tier usage, including using submitted content to improve their products. For this reason, **do not install decision-guard on a site containing confidential, regulated or real customer data while it is on free-tier access.** Use test or synthetic content only.

The app does not sell data, show advertising, or send content anywhere else. It contains no analytics or tracking.

## Access control

The app checks the viewing user's permissions on the source content before showing a decision or alert. If a user cannot see the original issue or page, the decision is hidden or masked for them.

## Data deletion

- Editing or deleting source content causes the related decision, vector and alerts to be removed or updated.
- To request removal of data stored by the app, email the contact address above and include your Atlassian site URL.
- Data held by Google or Groq is governed by their own policies and retention terms.

## Security

Data is kept in Atlassian Forge storage and handled under Atlassian's platform security. API keys for AI services are stored as encrypted Forge environment variables and are not visible to users. No method of storage or transmission is completely secure.

## Children

The app is intended for workplace use and is not directed at children.

## Changes

If this policy changes, the date at the top will be updated.

## Contact

Questions or data requests: rajiabdmalik@gmail.com
