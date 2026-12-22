---
id: auto-apply
title: Apply for Me
description: Fill and submit supported application forms for you, with a review step before anything is sent.
sidebar_position: 15
---

## What it is

**Apply for me** opens a job's application form in a browser on the server, fills it in from your resume and saved answers, and sends it after you approve. It works on forms hosted by **Greenhouse**, **Lever** and **Ashby**.

It never solves CAPTCHAs, never creates accounts for you, and never sends an application you have not chosen to apply for.

## Why it exists

Most application forms ask the same things: your name, your contact details, your resume, and a handful of questions you have answered before. Apply for me does the repetitive part and keeps the judgement calls with you.

Each time a form is filled, the server also learns how that kind of form works. Later applications through the same form need fewer questions and no AI calls, and you stop being asked to review forms that have already proven themselves.

## How to use it

1. Choose **Apply** on a targeted Kanban card, in the job detail panel, or in the job-specific resume editor. You can also open the job overview and find **Apply for me**.
2. Click **Apply** in the application panel. If the job needs a resume, this starts preparation. Click **Apply** again when the resume is ready. The editor saves pending changes before applying. The form is filled in the background; this takes one to three minutes.
3. Depending on what the form asked:
   - **Needs answers**: the form asked something we do not have an answer for (for example "Do you need sponsorship?"). Answer each question and press **Save and continue**. Your answers are saved and reused whenever another form asks the same question.
   - **Needs you**: the site showed a CAPTCHA, a sign-in or a verification code. Use **Open application** and finish on the company's site.
   - **Review**: check every answer, edit any text you want to change, and press **Approve and submit**.
4. When the site confirms the application, the job moves to **Applied**.
5. Open **Application history** in the application panel to see the steps recorded for the latest attempt. The history includes form discovery, missing required fields by page, and what happened during submission. It shows the most recent 100 recorded steps and omits answer values and resume contents.

### When you are asked to review

You review before anything is sent when **any** of these is true:

- The assistant filled in a field it had not seen on this form before.
- The form uses rules that are still being verified.
- An answer was written for you (shown with a **Written for you** badge). Written answers are submitted exactly as shown, including your edits.
- You marked an answer **Ask me every time**.
- This is your first application through this form.
- The form changed after you looked at it.
- You turned on **Review every application before it is sent** (Settings → Application Answers).

When none of these apply, the application is submitted without a stop.

### Saved answers

**Settings → Application Answers** lists everything you have answered. You can change an answer, delete it, or turn on **Ask me every time** so it is never filled in on its own (a good choice for salary expectations).

## Defaults and limits

- Supported: Greenhouse, Lever and Ashby forms. Other sites show "not supported yet" with a link to apply by hand.
- Apply prefers a direct Greenhouse posting when the job has one. For jobs imported from another board, it can look for the employer's posting on its careers site or Greenhouse board. Greenhouse board matches use the saved job title and location when available. If several postings match, Apply stops so you can choose the right one yourself.
- The hosted Cloudflare container uses Playwright Chromium with the stealth plugin enabled. If a site shows a CAPTCHA or asks you to sign in, finish on the company's site.
- One application at a time per job, and up to 20 applications per 24 hours.
- A job needs a generated resume before you can apply.
- If a form asks for a cover letter file and you have none, one is written for the job as a plain-text file. You read and can edit it at review, and it is uploaded exactly as you approved. Because it is written for you, those applications are always reviewed. A cover letter file you already have is used as is.
- Screenshots of the filled form are kept only while you review and are deleted once the application finishes or is cancelled.
- Your values (name, email, answers) are sent to the browser for the duration of one attempt. They are never stored in the shared form rules.
- AI-written answers use your own AI provider and key from **Settings**.

### How filling stays accurate

- Your resume is uploaded before anything is typed, and every typed value is checked afterwards. A value the site replaced is entered again; if it will not stay, the attempt fails rather than send it wrong.
- A dropdown is only filled by choosing a matching option. JobOps never presses Enter to force one.
- An answer you saved for the same question is used even without an AI model.
- A page with nothing to fill, such as a closed posting, is never submitted.

## Common problems

**"Check email"** The site did not clearly confirm receipt (or the connection dropped after you approved). A field error displayed after clicking Submit also triggers this status. The application may or may not have been sent, so it is never retried automatically. If [Gmail tracking](/docs/features/post-application-tracking) is connected, the application is marked submitted by itself when the site's confirmation email arrives. Otherwise check your email for a confirmation before applying again.

**"The site needs a CAPTCHA"** Sites decide when to show a CAPTCHA. Open the application and finish it yourself.

**"We couldn't identify a matching supported application form"** Open **Application history** to see which sources were checked and whether the lookup found no match, could not finish, or found multiple possible forms. The attempt stopped before filling the form. Older attempts may only show where the attempt stopped. Open the employer's careers site and find the posting by title and location. Apply there or use the direct Greenhouse, Lever or Ashby posting URL on the job.

**It keeps asking me to review** Review is expected the first time you apply through a form, whenever a run learned something new, and whenever something was written for you (a cover letter, for example). Once two applications through a form have been confirmed and nothing new or written is involved, later applications through it are submitted without a stop. You can also turn review on for every application in Settings → Application Answers.

**A question is asked again** Answers are matched by the question's wording and choices. If a form words it differently, you will be asked once for that wording.

## Related pages

- [Ready jobs and the orchestrator](/docs/features/orchestrator)
- [Resume PDF](./resume-pdf.md)
- [Post-application tracking](/docs/features/post-application-tracking) (settles "Check email" applications)
- [Settings](/docs/features/settings)
