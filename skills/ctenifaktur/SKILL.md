---
name: ctenifaktur
description: Turn Czech invoices, receipts and bank statements into accounting-ready files from the command line via the Čtení Faktur API. Use when the user wants data extracted from invoice PDFs or scans, a batch of documents turned into ISDOC, Pohoda XML or Money S3 XML, bank statements turned into GPC or SEPA XML, or any of it fed into Czech accounting software, and when they mention ctenifaktur, ISDOC, GPC or Czech invoice digitization. Uploading spends the user's credits.
---

# Čtení Faktur CLI

```bash
npm install -g ctenifaktur      # or: npx ctenifaktur <command>
ctenifaktur login               # opens a browser, mints the key, stores it 0600
```

`login` is the user's to run, not yours: it opens a browser, shows a
verification code they have to type into the page, and waits for them to pick an
office and approve. Only **Číst doklady** is ticked to start with, so before they
run it tell them which other permissions the task needs: **Nahrávat doklady** for
`upload`, **Číst bankovní výpisy** and **Nahrávat bankovní výpisy** for the
statement commands. An issued key cannot be widened. The command blocks until
they approve, so do not run it in the background and do not
run it with a key you invented or found in a file. If the user is not logged in,
ask them to run it and stop. In CI, `CF_API_KEY` wins over the stored key, so a
pipeline needs no login at all.

```bash
ctenifaktur login [--key] [--no-browser]                     # get a key via the browser
ctenifaktur logout                                           # forget it again
ctenifaktur units                                            # accounting units
ctenifaktur credits                                          # credits the office has left
ctenifaktur documents [--unit <id>] [--page <n>] [--limit <n>] # stored documents, no batch id needed
ctenifaktur upload <file...> [--unit <id>]                   # upload, wait, print document ids
ctenifaktur upload-statement <file...> [--unit <id>]         # same, for bank statements
ctenifaktur status <batch-id>                                # check a batch, running or finished
ctenifaktur export <ids...> --format <isdoc|pohoda|money-s3|abra-flexi|kastner-stereo> [--out file]
ctenifaktur export-statement <ids...> --format gpc [--out file]

ctenifaktur version                                          # installed build, for feature checks
ctenifaktur --json <command...>                              # parse this, not the prose
```

**`ctenifaktur --help` documents every flag, the limits and the exit codes.**
Read it before guessing. Output is Czech; the error `code` before the colon is
English and stable, the prose after it is not.

**Use `--json` whenever you are going to read the output yourself.** It is a
global switch, it works on every command, and with it standard output is exactly
one JSON document and nothing else — progress and warnings go to stderr. Read
the prose mode only when you are showing the output to the user.

For `units`, `credits`, `documents`, `status`, `upload` and `upload-statement`,
the document is the `/api/v1` response passed through, so it is the shape the
OpenAPI document specifies — with one exception on the two upload commands,
which mark the files that never reached storage themselves; see below. `export`,
`export-statement`, `login`, `logout` and `version` have no API response to
pass through, so those documents are the CLI's own; all but `version`, which is
just `{"version":"…"}`, are described below. `--help` is the
one command with no document at all: it stays prose and goes to stderr.

## Rules

**Confirm before uploading.** Each extracted document costs a credit, and one
scan can hold several receipts, so a 30-file batch can cost more than 30
credits. A document longer than 10 pages costs one more credit per three pages
started beyond the tenth, so 24 pages are 6. Data read from an ISDOC or other
XML file embedded in the PDF costs one credit at any length. A Pohoda XML file
costs one credit per ten invoices started. List the files for the user and wait
for a yes. Never upload a directory you have not enumerated. `ctenifaktur
credits` prints how many credits are left: those from the plan reset at the date
it prints, the extra ones do not. What a bank statement or a document longer
than 10 pages costs is known only during processing.

**Split a PDF with several invoices first.** Only a scan with several documents
on one page is split for you. A PDF with one invoice after another is read as a
single document, so 30 invoices come back as one wrong document, priced by its
pages. Send one file per invoice.

**Never re-upload to recover.** `upload` can block for up to 30 minutes, so a
tool timeout or a dropped connection kills it more often than any other
command. The batch keeps running on the server regardless. Recover
with `ctenifaktur status <batch-id>`, using the batch id from the `Dávka …`
line — which is on stdout normally and on stderr under `--json`. Re-running
`upload` extracts and bills everything a second time, unless you reuse the
exact same `--idempotency-key`. A rate limit mid-batch is not one of these
cases: the CLI waits out `Retry-After` and retries, and if the limit still
holds it ends by printing the `status` command to recover with.

**Exit `1` does not mean nothing worked.** A batch that ends
`completed_with_failures` also exits `1`, on purpose, so scripts cannot mistake
a partial run for a clean one. Read the per-file lines — or `uploads[]` under
`--json`: the documents that came back are real and exportable.

**A bank statement is never an invoice.** The two have separate commands, and
the command IS the declaration — nothing sniffs the file. `upload` on a bank
statement is accepted, billed, and exports as an invoice from the bank with
every amount zero, so check what the file actually is before choosing.
Statements take PDFs, images, payment-gateway CSV reports and Komerční banka
statements in the BEST format (`.okm`, `.kmo`). A PDF or an image costs one
credit per three pages started, so a 30-page statement is 10 credits, and that
price is only settled during processing; a CSV report or a BEST file is a flat
one credit, even when it holds several statements, because it is parsed without
the AI. A gateway report carries no account number and both export formats need
one, so `export-statement` on one fails with `invalid_request` until someone
fills the account in in the web app; the upload is billed either way, so say so
before uploading one. Their ids belong to
`export-statement` (`gpc`, `sepa-xml`) and are refused by `export` as
`not_found`; `status` marks such a batch `(bankovní výpisy)`. Statement commands
need a key issued with the bank-statement permissions ticked, otherwise
`insufficient_scope` — a key issued for documents alone cannot be widened, the
user has to issue a new one.

**One accounting unit per export.** Applies to documents, not to statements.
The file carries one IČO. Mixing units is
rejected with `mixed_accounting_units`, and the refusal lists every document
with its `accountingUnitId` and `ico` on its own line underneath — split by
those lines and run `export` once per unit. `--format isdoc` returns a `.isdoc` file for a single document
but a ZIP for several, so do not hand `--out` an `.isdoc` name for a
multi-document export; `pohoda`, `money-s3`, `abra-flexi` and `kastner-stereo` always return one XML file.

**Pass export warnings on.** `export` can succeed with warnings: the file is
saved and the exit code is `0`, but the imported data may need a correction by
hand. Tell the user every text before they import the file. The texts are on
stderr, or in `warnings` under `--json`. When `warningCount` is higher than
the number of texts, the server shortened the list; the user sees the rest when
exporting in the web app. On `export-statement --format gpc`, a warning, or
`"statementNumberCollision": true`, means a statement in another currency has
the same statement number, so the user needs a separate account per currency in the
accounting program. A missing field does not prove the number is unique.

**One Stereo agenda per export.** KASTNER Stereo imports a file into a single
agenda, so `--format kastner-stereo` takes only received invoices, only issued
invoices, or only orders of one direction. A mixed batch is refused with
`invalid_request`, and each listed document's message names its agenda: split
by agenda and run `export` once per agenda. An issued invoice or an order with a
line that has no price is refused too, because Stereo books those from the lines;
the user fills the price in the app.

**Idempotency.** Each run generates a fresh key, which covers a retried network
call but not you running the command twice. If the upload is scheduled or you
may retry it, pass `--idempotency-key` yourself and reuse the same value with
the same files and `--unit`. The key protects for 24 hours; after that the same
command uploads and bills again. The upload addresses behind it last only 15
minutes. A re-run between the two ends as `cli_upload_failed` even when the
first run went through, and its message carries the batch id: check it with
`status` before you choose a new key.

**No key.** Have the user run `ctenifaktur login` and wait. It opens a browser
and issues the key there, so they do not need to visit settings first. Issuing
one needs the permission to manage the team, on any plan including the free one;
a colleague without it has to ask an admin. The key then lives under **Tým a
nastavení → API klíče**, named after their machine, which is where they revoke
it. Never put a key in a command line, a file you write, or a commit: the whole
point of `login` is that the secret never passes through either.

**Find an existing document without a batch id.** Use
`ctenifaktur --json documents`. It returns stored-document metadata from newest
to oldest, including ids that no retained upload batch can rediscover. Narrow
with `--unit`; move through older
pages with `--page` and `--limit`. The response is metadata only, so use the id
with `export` rather than looking for supplier or amount fields in it.

## Reading the output

```
faktura-01.pdf: e48428a7-52af-4dc2-981f-dfba661a71ae, af668802-4304-4623-9ec4-fd89293e69e0
sken.jpg: zpracovává se                 not done yet, only ever seen via status
uctenka.pdf: selhalo (source_rejected)  this file failed, the rest ran on
Stav dávky: completed_with_failures
```

When the whole command ends with `insufficient_credits` and prints no batch, the
upload was refused before it started: the office has less than one credit per
file. Nothing was uploaded or charged, so after a top-up run the same command
again, with the same `--idempotency-key` if you passed one.

The code in brackets says what to do next:

- `source_rejected`: the same file will fail the same way, so do not re-send it.
- `insufficient_credits`: the office cannot afford this bank statement or
  document longer than 10 pages. Nothing was charged. Once it tops up, upload
  that one file again, with a fresh `--idempotency-key` if you pass one.
- `processing_failed`: usually nothing was charged. A file that was read without
  a usable result is refunded only for the first few such files of the office a
  day, so check that it is legible instead of sending it again and again. A PDF
  longer than 40 pages always ends here and is not charged, so split it. So does
  a Pohoda XML file with more than 500 invoices, or one the office cannot afford
  in full. A bank statement longer than 300 pages ends here too: have the user
  download a shorter period from the bank. Data read from an embedded XML file
  has no page limit.

A `neúplné` line on stderr means the upload worked but the file held more
invoices than came out, and the two counts want opposite responses:
`nezpracováno` (discarded) are invoices that were recognised but never
processed, usually because credits ran out. They were not charged. The count
also covers invoices left out when an error stopped processing partway through
the file; the office then pays only for the invoices that were stored. The
output does not say which cause applied, so upload just the part of the file
that holds them right away, and wait for a top-up only when that upload returns
`insufficient_credits`. Sending the whole file
again also extracts and bills the ones that did come out, and stores them twice.
A scan with more than 100 documents on it also ends here even with credits left,
and that one has to be split. `bez vytěžených dat` (unparsed) are ones nothing
could be read from, where re-uploading the same file burns credits for the same
result. Either way say so, because the batch otherwise reads as finished.

### The same batch under `--json`

```jsonc
{
  "id": "7da58615-…", "kind": "documents", "status": "completed_with_failures",
  "counts": { "total": 3, "pending": 0, "processing": 0, "completed": 2, "failed": 1 },
  "uploads": [
    { "uploadId": "0b9c…", "fileName": "faktura-01.pdf", "status": "completed",
      "documentIds": ["e48428a7-…"] },
    { "uploadId": "4d17…", "fileName": "sken.jpg", "status": "completed",
      "documentIds": ["af668802-…"],
      "incomplete": { "discarded": 2, "unparsed": 1 } },   // same warning as the `neúplné` line
    { "uploadId": "7a62…", "fileName": "uctenka.pdf", "status": "failed",
      "documentIds": [],
      "errorCode": "source_rejected" }                     // same code as the brackets
  ]
}
```

Everything above applies unchanged; it is the same information as a structure.
Ids for an export are `[.uploads[].documentIds[]]`, what failed and why is
`.uploads[] | select(.errorCode)`, and `kind` says whether those ids belong to
`export` or to `export-statement` — in prose mode that fact is a parenthesis on
one line, here it is a field.

`upload --json` prints this same document once, when the batch finishes, so a
run you had to recover with `status` parses identically to one that completed.
The `Dávka <id>` line you recover with is on stderr in this mode — capture it
too, or you lose the batch id if the run is killed.

An error is a document as well, and it is the API's own envelope:

```json
{ "error": { "code": "mixed_accounting_units", "message": "…",
             "details": { "documents": [{ "id": "…", "accountingUnitId": "…", "ico": "…" }] } } }
```

Branch on `error.code`, never on `message`. `details` is what the refusal tells
you to split the batch by, so a mixed-unit export is now a `group_by` rather
than a parse of Czech.

`error.code` comes from one of three namespaces. The API's own codes are in the
OpenAPI document. `http_<status>` means the response carried no error envelope
at all, almost always a gateway `502`/`503` in front of the app — treat it as a
transient outage, not as a rejected request. Codes prefixed `cli_` come from the
CLI itself: `cli_usage` (you called it wrong), `cli_not_logged_in`,
`cli_file_not_found`, `cli_upload_failed` (no upload was confirmed;
the batch may still have gone through, so check the id from the message with
`status` before you upload again), `cli_timeout` and `cli_network`, `cli_unexpected`.

`cli_timeout` and `cli_network` on an `upload` mean the batch may well still be
running: recover it with `status`, using the batch id from the `Dávka` line on
stderr — capture stderr, because the document carries the id only inside the
Czech `message`. On any other command they just mean the request did not get
through, and there is no batch id to recover with; retry the command.

`documents --json` returns metadata for finding a document, not its extracted
supplier, amounts or line items. There is no JSON export format for the contents
of a document, and asking for one is a dead end: extracted document data leaves
the service only as ISDOC, Pohoda or Money S3. `export --json` itself works, it
just answers with where the file landed. If the user wants an analysis over the
invoice contents, export the documents and read that file.

## Beyond the CLI

The OpenAPI document is public and needs no key:
`https://ctenifaktur.cz/api/v1/openapi.json?lang=en`
