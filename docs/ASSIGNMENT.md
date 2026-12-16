# Practical: Heron Claims

## Background

Heron Claims is a B2B product that home insurers use to handle their customers' claims. Claim handlers upload the claim forms policyholders send in, the system reads them, approval rules that each insurer sets up decide who must sign off each claim, adjusters assess and approve the amount to settle, and finance admins pay it, often in several instalments. Partner systems, such as policy administration and banking software, connect through a public API and webhooks.

Many insurers share one deployment, and each insurer is an **organisation** in the system. Organisations will use this with real customer and financial data, and they are regulated: they must acknowledge every claim within a set time.

This practical is larger than a typical take-home. Plan your time, and tell us in your Notes what you prioritised and what you left out.

## Users

Every user belongs to one organisation and has one role:
- **Handler**: uploads claim forms, checks and corrects what was read from them, manages policies, acknowledges claims and answers adjusters' questions. Handlers see every claim in their organisation.
- **Adjuster**: assesses the claims waiting for their sign-off: sets the settlement amount, approves, denies or asks for more information. Adjusters see the claims waiting for them and the ones they have already decided.
- **Admin**: everything a Handler can do, plus the organisation's settings, users, approval rules, API keys and webhooks. Admins record payments and can also approve claims when a rule asks for an Admin.

## What to build

1. **Sign-in.** Users sign in with email and password. Each user has a timezone.

2. **Policies.** Handlers and Admins keep a list of policies, each with a policy number, the policyholder's name and date of birth, a cover type (Home, Contents or Landlord) and an excess: the amount the policyholder pays towards any claim. Handlers can enter or change a policyholder's date of birth but can't see it once saved. Only Adjusters and Admins can view it, for identity checks.

3. **Claims.** A Handler uploads a claim form (PDF only, up to 10 MB), which creates a claim in the Reported state. The time it was received is recorded. Files are stored in S3-compatible object storage.

4. **Claim form reading.** Claim forms are text-based PDFs, such as the ones produced by an online claim form or a broker's system. After upload, each form is read automatically: extract its text and find the policy number, policyholder name, date of incident and amount claimed, plus a short description. Suggest a type of loss: Water damage, Fire, Theft, Storm, Accidental damage or Other. Each value gets a confidence score from 0 to 1 showing how sure your extraction is of it. Users can see the processing status of each form and correct the values, and the Handler links the claim to a policy from the list.

   Forms don't share one layout, but many look like this:
   ```
   HOME INSURANCE CLAIM FORM
   Policy number: HH-4482190
   Policyholder: Margaret Ellis
   Date of incident: 2026-10-03
   Type of loss: Water damage
   Amount claimed: £18,450.00

   Description:
   A washing machine hose split while we were out. Water came through
   the kitchen ceiling into the living room below.
   ```
   Expect variation: other labels such as "Policy no.", "Insured", "Date of loss" or "Total claimed"; dates written like "3 Oct 2026"; amounts with or without a currency symbol; no "Type of loss" line, so the type has to be suggested from the description; and values that are missing altogether. All amounts are in the organisation's currency. You don't need to handle every layout in the world. Tell us in your Notes what yours copes with.

   Extraction must run locally inside your Docker Compose setup, with no external services or API keys. Scanned documents and photos are out of scope, so you don't need OCR.

5. **Workflow.** A claim moves through these states:
   - **Reported**: uploaded; the Handler checks the values, links the policy and acknowledges the claim.
   - **In assessment**: acknowledged, and waiting for the sign-offs the rules require (see 6). Any user in the claim's approver group can set the **settlement amount**. Approvers then approve that amount; if someone changes the amount, approvals already given no longer count.
   - **Information requested**: an adjuster has a question, with a comment. The Handler answers and sends the claim back, and the rules are checked again.
   - **Denied**: with a reason. This is final.
   - **Approved**: every required approval of the settlement amount has been given, by different people.
   - **Partly paid**: at least one payment has been recorded, but not the full amount payable.
   - **Settled**: the full amount payable has been paid. This is final.

   Nobody can approve a claim they acknowledged. Admins can reassign a claim's approvals to a different adjuster, for example when someone is on holiday.

6. **Approval rules.** Admins set up their organisation's approval rules in the app, without code changes. Each rule has:
   - **Conditions** on the claim's amount claimed, type of loss, the policy's cover type, or the number of days from the incident to the day the claim was received. The operators are equals, does not equal, greater than, less than and is one of. A rule's conditions are combined with either AND or OR.
   - **One outcome**: either *require N approvals* (1 to 3) from a group (all Adjusters, all Admins, or named users), with a priority of Low, Normal, High or Urgent; or *deny automatically* with a reason.

   Rules are checked when a claim is acknowledged, and again when it comes back from Information requested, in the order the Admin puts them in, and the first rule that matches decides. If none match, the claim needs one approval from any Adjuster, at Normal priority. Admins can add, edit, reorder, turn off and delete rules. Each claim shows which rule decided its approvals.

7. **Payments.** The amount payable on an approved claim is the settlement amount less the policy's excess, and never less than zero. Admins, or a partner system through the API, record payments against it, each with an amount, a date and a payment reference. The payments on a claim must never add up to more than the amount payable. The claim becomes Partly paid after the first payment and Settled when the payments reach the amount payable. If nothing is payable, an Admin can mark the approved claim Settled directly.

8. **Acknowledgement deadline.** Regulators require every claim to be acknowledged within *N* business days. *N* is an organisation setting with a default of 5.
   - A claim must be acknowledged by 23:59 on the *N*th business day (Monday to Friday) after the day it was received.
   - The day received is judged in the organisation's timezone. A claim received on a Saturday or Sunday counts as received on the following Monday.
   - A claim still in Reported after its deadline is **overdue**.

   The days from incident to receipt, used by the rules, count from the date of incident to the actual date received in the organisation's timezone, weekends included.

9. **Claim list.** Users can filter claims by state, approver, type of loss, policy and date range, sort them, and page through them. Overdue claims and each claim's acknowledgement deadline are shown. Each claim has a detail view with its values, form, approvals, payments and history.

10. **Live updates.** When a claim changes, everyone looking at the list or at that claim sees the change without reloading. The detail page shows who else is viewing the claim right now. If a user saves changes to a claim that someone else has changed since they opened it, don't overwrite the other person's changes: tell the user and let them reload.

11. **Public API.** Admins create API keys for partner systems, choosing read-only or read-write access, and can revoke them. With a key, a partner can:
    - list claims (filtered by state and by "changed since") and get one claim;
    - create a claim by uploading a claim form PDF, with an optional external reference;
    - record a payment on an Approved or Partly paid claim, with an amount and a payment reference.

    Lists use cursor-based pagination. Each key is limited to a request rate you choose and document; past it, the API answers 429. Publish an OpenAPI description of the API.

12. **Webhooks.** Admins can register URLs to be notified of the events `claim.status_changed`, `claim.approved` and `claim.payment_recorded`, for example to update a policy administration system.

13. **Email notifications.**
    - Adjusters are emailed when a claim needs their approval.
    - The Handler who acknowledged a claim is emailed when it is denied or information is requested.
    - All Admins are emailed when a claim passes its acknowledgement deadline without being acknowledged.

14. **Reports.** For Admins:
    - claims by state and by type of loss;
    - the share of claims acknowledged on time, per month;
    - total paid and total still payable on approved claims, per month;
    - average days from received to settled.

    Reports can be filtered by date range. Any filtered claim list can be exported to CSV; organisations can have hundreds of thousands of claims, so the export may take a while, and the user downloads the file when it is ready.

15. **Audit history.** Admins can see who changed what, and when: on each claim, on approval rules, on API keys, on payments and on policyholders' dates of birth. Changes made through the public API show which key made them.

16. **Organisation settings.** Timezone, currency and the acknowledgement period in business days.

## If you have time

These are optional. Pick any, or something else you think matters:
- previewing which existing claims a draft rule would match before saving it;
- a webhook delivery log, with a way to send a delivery again;
- an admin view of processing failures;
- a metrics endpoint;
- comments on claims with @mentions.

## What we provide

This brief and a `samples/` folder with three example claim forms as text-based PDFs. They are a starting point, not a test set: make more of your own to cover the variations described above. A word processor or a browser's print-to-PDF will produce text-based PDFs.

## Technical requirements

- The backend uses Node.js, TypeScript, Express and MySQL 8. The frontend uses React and TypeScript. Use any other libraries you like, and add Redis if you need it.
- Everything runs with Docker Compose. That includes the API, the frontend, MySQL, S3-compatible storage (MinIO or LocalStack), a local SMTP catcher such as Mailpit, and anything else you add.
- In production we run several copies of the API behind a load balancer, plus one or more background workers. Your Compose setup must do the same: **at least two API containers behind one entry point** (for example nginx), so we can test the app that way.
- The load balancer needs a liveness endpoint and a readiness endpoint.
- Write the code so it could run on AWS in production: use the AWS SDK for storage, and keep all configuration in environment variables.
- Provide a seed command that creates **two organisations, each with at least one user of every role**, plus policies, a few approval rules and enough claims in different states to make the app meaningful to explore.
- Provide a second command that loads **200,000 claims** into the first organisation, so we can try the app at a realistic size. It should finish in under 10 minutes.

## How we will run it

We will run **exactly the commands in your README**, in order, on a clean Ubuntu 24.04 (x86_64) machine that has only Docker Engine 27 and Docker Compose v2 installed. Nothing else is installed: no Node and no make.

If the application does not start this way, the submission is not evaluated. Please test it from a fresh clone before you submit.

## What to submit

Submit a GitHub repository and give us access by the deadline in your invitation. The README must include:
- the setup, seed and large-data commands;
- the demo login for each seeded user, and how to get an API key for each organisation;
- where to find the OpenAPI description;
- how to run your tests;
- a **Notes** section, where you can tell us anything you want about your work.

## AI tools

Use any AI tools you like; we expect you to. If you want, you can include your AI session transcripts or prompts in the repo.
