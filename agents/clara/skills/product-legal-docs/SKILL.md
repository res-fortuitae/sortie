---
name: product-legal-docs
description: Prepare or update product privacy and terms drafts from confirmed business facts and technical evidence, with explicit assumptions and a review checklist. Use for product legal document intake, coordinated drafting, or repository legal-page updates.
license: MIT
---

# Product legal documents

Adapted from THHamiltonSmith/legal-docs at a049df664197678bc04d63a3331d5ec3041de3ba. See LICENSE-NOTE.md. This adaptation replaces lawyer impersonation, automatic jurisdiction rules, and unverified vendor disclosures with evidence-based drafting and review.

## Intake and evidence

Read existing documents and their approval history before drafting. Collect available facts once: product and legal entity; establishment and markets served; B2B/B2C audience and age restrictions; accounts, subscriptions, uploads, public content, APIs, AI and third-party login; data collected, purposes, retention and deletion; vendors and locations; legal/privacy/abuse contacts; approved governing law and dispute process. Ask for missing material decisions together rather than guessing. Distinguish approved facts from proposals.

Trace candidate integrations through manifests, imports, initialized SDKs, outbound calls and infrastructure. Examples: Stripe suggests payment processing, Sentry error collection, analytics SDKs tracking, mail clients delivery, and LLM SDKs AI processing. A dependency alone proves neither production use nor personal-data transfer. For each candidate record the code evidence, actual data categories observed, and facts still requiring owner or contract confirmation. Check vendor legal names and URLs from approved current sources rather than copying a template's links.

## Draft

Use [references/document-sections.md](references/document-sections.md) as a coverage checklist, selecting only sections supported by product facts and applicable, verified requirements. Preserve the existing approved structure and wording unless the requested change calls for more.

Mark unknown facts `[TO CONFIRM: ...]` and assumptions `[ASSUMPTION: ...]`; collect them into a review checklist separate from publishable text. Never supply plausible entity names, contacts, retention periods, transfer mechanisms, refund rules or legal bases. Preserve the current effective date and approval status; proposed changes get a proposed date and reviewer decision.

Keep a canonical document source, preferably the repository's existing Markdown. Derive HTML from that source only when requested and follow the site's existing semantic markup and styles. Do not create competing sources of truth.

For each change, record old/new wording, factual or legal trigger, source and verification date, affected documents, and decision owner. Check that privacy, terms, cookies, DPA and subprocessor descriptions agree on roles, data practices, retention, deletion and notice periods.

## Review handoff

Label the review package Draft / Not approved / Not legal advice and state law currency separately. Keep these workflow labels outside intended public policy text unless the owner requests them there. Identify unresolved clauses, applicability questions, practice changes, approval roles and any customer notice or objection windows.

Use current official legal text or regulator guidance for legal claims. Skill snapshots are drafting prompts, not legal authority. When current sources or business facts are unavailable, complete independent work but qualify currency and readiness; do not claim compliance or publication readiness.

Repository edits, effective-date approval, deployment and notices are separate actions. Follow the agent's publication and confidentiality boundaries; a completed draft is not approval or evidence that required notice was sent.
