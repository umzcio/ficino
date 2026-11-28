# TS Port 06: cutover record and carry-forward

Plan: `2026-11-06-ts-port-06-cutover.md`. After plan 06 the TypeScript server is the only backend; the Python services
are recoverable at the git tag `python-final`. Host steps (registration, proxy, auth key, the real restore) were the
controller's and live in its private runbook, so no host name, tailnet name, path or archive id appears here.

## 1. What plan 06 delivered

**Deploy files (Tasks 1-2).** The server image's `HEALTHCHECK` gained interval, timeout, start-period and retry flags.
`docker-compose.yml` is the generic stack (project `ficino`: `postgres` on `pgvector/pgvector:pg18`, `api` and `worker`
from one `ficino-server:local` image with shared `uploads`/`figures`/`media` volumes, `web` as `ficino-web:local`) and
publishes nothing. `.env.example` documents every server setting in one file (the usual ones first, the rest
commented out at their defaults; `.env.secrets.example` is gone) and is read by the api and worker only;
`postgres.env.example` holds `POSTGRES_PASSWORD`, the one setting Postgres reads. `frontend/.dockerignore` keeps host
build output out of the web context. A host-only, gitignored
`docker-compose.override.yml` makes the stack reachable, built from one of two tracked examples: `deploy/loopback/`
(web on `127.0.0.1:8080`) or `deploy/tailnet/` (a Tailscale sidecar in kernel mode, Serve config in `serve.json`, and
`web` in the sidecar's network namespace with the owner-gated nginx template in `deploy/web/tailnet/`).
`deploy/README.md` explains the layering. `npm run test:deploy` renders every layer and runs the nginx template in
throwaway containers.

**e2e and CI (Tasks 3-4).** `docker-compose.e2e.yml` (project `ficino-e2e`, images `ficino-server:e2e` and
`ficino-web:e2e`, web on `127.0.0.1:${FICINO_E2E_PORT:-3070}`) carries its dummy env inline. `scripts/e2e-stack.sh`
drives it (`up [--ollama] | ci | full | down | logs`) and writes a JSON report per run. The Playwright harness
defaults now point at the e2e containers and port, so a bare run can never seed fixtures into a real deployment; the
full suite can seed one real sample paper. CI runs the `ci` project on that stack on ubuntu-24.04 and runs the
deploy checks in their own job.

**Re-embed (Task 5).** `chunkEmbedText` is shared by ingestion and the re-embed. `reembedUserChunks` re-embeds a
user's chunks in batches with the model their settings resolve to (`loadJobSettings`, nothing mutates `process.env`),
writing each chunk's vector and `metadata.embed_model` in one `UPDATE`. The CLI is `node dist/db/reembed-cli.js`
(`npm run reembed` in a checkout).

**Restore (Tasks 6-10).** A pg_dump COPY-block parser and a synthetic archive builder (the only fixtures the restore
tests use); post-load cleanup (`cleanupRestoredData`); a data-only, single-transaction database restore re-keyed to the
stub user with catalog-driven foreign-key and leftover-id checks; a checksum-verified copy of the archive's storage
objects into the TS layout; and the `node dist/restore/cli.js db | files | verify` CLI. The runbook, in generic form, is
in `server/README.md`.

**Plan-01 process fixes (Task 11).** `parseBool` throws on an unrecognised value, CSRF rejections are logged, and the
first registration is serialized.

**Signals and the porting ledger (Task 12).** SIGTERM/SIGINT shutdown of the api and the worker is pinned by tests that
spawn the real entries; `server/test/PORTING.md` has no open line.

**Python removal (Task 13).** `api/`, `worker/`, `shared/`, `infra/`, the golden generators, the Python CI jobs and
their configs were deleted; the local annotated tag `python-final` points at the last commit that had them.
`server/test/fixtures/goldens/README.md` records the goldens' provenance.

**Docs (Task 14).** `README.md`, `AGENTS.md`, `FEATURES.md`, `server/README.md` and `tests/e2e/SKIPS.md` describe the
TS-only, self-host stack; pre-existing host-specific values in older docs were replaced with placeholders; this file.

## 2. Deliberate changes

1. **`parseBool` throws.** An unrecognised boolean env value (for example `ALLOW_REGISTRATION=ture`) stops the process
   at boot instead of silently meaning the default. Unset or blank still means the default.
2. **CSRF rejections are logged** as `csrf_rejected` with the method, the path and which half (cookie, header) was
   present; never the token values.
3. **First registration is serialized.** The user count, the email check, the hash and the inserts run in one
   transaction under a Postgres advisory lock, so two simultaneous first sign-ups cannot both become the first user.
4. **Image healthcheck flags.** `HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5` on
   `/health`; compose's api healthcheck repeats them, and the worker disables the inherited one.
5. **Deploy nginx (tailnet).** 403 unless `Tailscale-User-Login` equals `FICINO_OWNER_LOGIN` (an empty or unset login
   never matches); listens on `127.0.0.1:80` only; the client address comes from Serve's `X-Forwarded-For`
   (`set_real_ip_from 127.0.0.1`), so the api's per-IP limits see the tailnet peer; 300 s proxy timeouts for long LLM
   calls; `/` redirects to `/ficino/`.
6. **Restore cleanup rules** (Task 7, in this order): paper and figure paths rewritten to `/app/uploads/<paper>.pdf` and
   `/app/figures/<paper>/<file>`; double-encoded jsonb arrays decoded; `figure_url` dropped from every post and the
   leading user id stripped from `audio_key`; a legacy stitched podcast (segments with `audio_key`s) cleared;
   `user_posts` `pending` set to `error`; `corpus_syntheses` `pending`/`generating` healed to `complete` when they
   hold messages, else set to `error`; `paper_summaries` `generating` only counted; chunks without `embed_model` tagged
   with the source model; `feed_posts` rebuilt from the cleaned posts; any remaining jsonb shape violation aborts.
7. **Postgres reads only `postgres.env`** (final review). The plan gave `postgres` the project `.env`, which carries
   `SIGNED_URL_KEY`, the provider and ElevenLabs keys and the database URL; the base now gives it only
   `postgres.env` (`POSTGRES_PASSWORD`, from `postgres.env.example`), and `.env` reaches the api and worker only.
8. **`restore files` never overwrites a file in place** (final review). A target with the planned bytes is kept as
   `already in place`; one with other bytes (or that is not a regular file) is kept as `target differs` and named on
   stderr, so a re-run after the api regenerated media leaves the new render alone. `--force` replaces differing
   targets. The copy is now checked against the manifest size (and md5) rather than the source's size at copy time.
9. **The dump parser is stricter** (final review). A `COPY … FROM stdin` header with trailing whitespace is read; any
   other `COPY … FROM stdin` line it cannot read throws, and so does a `\.` outside a block (a header it missed).
10. **`scripts/e2e-stack.sh ci|full` check the port** (final review): they refuse to run unless the running
    `ficino-e2e-web` publishes `127.0.0.1:$FICINO_E2E_PORT`, so the suite can never be aimed at another stack.
11. **The persona system preamble no longer prescribes a `{"posts": [...]}` reply** (found in production right after
    the cutover). The Python preamble said `Your output is JSON: {"posts": [{"text": ..., "type": ...}]}`, which
    contradicts every user prompt's single-object format. Anthropic followed the user prompt; the default local model
    followed the preamble about half the time, and those posts were dropped (`persona_post_missing_content`). The
    sentence now reads `Your output is a single JSON object in exactly the format the request specifies.`, the one
    deliberate divergence from the Python constant (recorded in `server/test/helpers/preamble.ts`; this resolves the
    worker inventory's W §9.8 note). A reply that still arrives wrapped (`{"posts": [post, ...]}` or `{"post": post}`,
    first element a plain object) is unwrapped with a `persona_post_unwrapped` warning, and inside an unwrapped post
    a non-empty `text` stands in for a missing or falsy `content`.
12. **A thread that follows its prompt is kept.** The thread prompt asks for `thread_posts` and no `content`, but
    validation required `content` (Python too), so such threads were dropped. A thread with a usable `thread_posts`
    list and no `content` now gets the joined thread as its `content` (the feed search text; the UI renders
    `thread_posts`).
13. **`num_posts` is bounded** (security review). Python accepted any integer for `POST /feed/generate`'s `num_posts`,
    and a `persona_key` request skipped the 1..50 `posts_per_generation` cap, so a huge value (or a long digit string,
    which became `Infinity`) drove the synchronous post planner until the worker ran out of memory. The route now
    answers 422 outside 0..50 (`0` still means the default), and the worker clamps every `generate_feed` job: a
    missing, non-finite or below-1 count is the default 12, anything else is truncated and capped at 50. One constant,
    `MAX_POSTS_PER_GENERATION` in `server/src/shared/constants.ts`, is both bounds and the setting's max. The shipped
    UI always sends 3, so nothing visible changes.
14. **Request bodies are capped** (security review). Python set no body size limit on its JSON routes, and neither
    did the port: every `body(schema)` route buffers the whole body before validating it, so a large body cost memory
    in proportion to its size (only the reverse proxy's upload-sized limit stood in front). Every request body is now
    capped at `MAX_JSON_BODY_KB` (default 1024 KiB) with hono's `bodyLimit`: a declared `Content-Length` over the cap
    is rejected before the body is read, and a chunked body is cut off once it passes the cap. Either way the answer
    is 413 `{"detail":"Request body too large"}`. `POST /papers` is exempt and keeps its own `MAX_UPLOAD_SIZE_MB` cap.
    No shipped client sends a JSON body anywhere near the cap.
15. **Model output sets only the post's text fields** (security review). Python started every finished post from the
    model's whole JSON object and only overwrote some keys, so a reply steered by a hostile paper could store its own
    `figure_url`, `figure_id`, `figure_caption`, `audio_url`, `audio_key`, `deleted`, `regenerated`, `_task_id` or
    engagement counts, and claim `post_type: "figure"` with no figure; the browser then loaded the model's URLs.
    `startPost` in `server/src/feed/slots.ts`, the first step of `finishPost`, `finishRegeneratedPost` and
    `finishChapterPost`, now builds a new post from the fields the prompts ask for (`post_type`, `content`,
    `paper_ref`, `thread_count`, `thread_posts`, `quoting_handle`, `quoting_content`, `replying_to`); persona, id,
    time, sources, category, figure fields and engagement counts come from the worker only. The model's `post_type`
    still wins, except `figure` without a figure the worker picked, which falls back to the slot type (`post` for a
    figure slot). Model-supplied engagement counts are no longer kept, so two chapter goldens' `likes`/`retweets`
    now read the server default. Posts already stored are unchanged.
16. **Contextualization is capped per paper** (security review). Python made one contextualizer call per chunk with
    no ceiling, and `chunk_max_tokens` (user-settable, down to 100) sets how many chunks a paper has, so one
    text-dense upload could drive thousands of Anthropic calls on the operator's key, or hours of a shared Ollama,
    until the soft time limit. `CONTEXT_MAX_CHUNKS` (default 200, at least 1) now caps it: a paper with more chunks
    than that is stored with no contextual prefixes and no contextualizer call is made; the worker logs
    `contextualizer_chunk_cap_hit` with the chunk count, the cap and the provider. The whole paper is skipped rather
    than its first 200 chunks contextualized, so a paper's chunks are either all prefixed or none are (a half-prefixed
    paper would rank its front chunks differently from the rest), and an oversized upload, whose text the prompt
    truncates at `CONTEXT_MAX_PAPER_CHARS` anyway, costs no calls at all. Papers at or under the cap, and every paper
    when `CONTEXT_PROVIDER` is `none`, behave as before.
17. **An ingestion soft-limit timeout is not retried** (security review). Python's `process_paper` sent every
    exception, the soft time limit's included, to `self.retry` (two retries), except that the contextualizer step
    caught it and carried on without prefixes; the port retried every soft-limit abort, so one over-long upload ran
    the whole pipeline, provider calls and all, up to three times. When the job's soft limit (not a pg-boss abort)
    stops `process_paper`, the paper is still marked `error` with the abort's message, and the job now returns
    `{status: "error"}` instead of rethrowing, as the embedding-unavailable path already did, so pg-boss completes it
    without a retry; the worker logs `ingestion_soft_limit_not_retried`. Every other failure, a pg-boss abort included,
    still rethrows and is retried. `JobContext.softLimitHit()` tells the two aborts apart.
18. **PDF work is bounded** (security review). Python's PyMuPDF extraction, rendering and figure detection had no
    page or size limit; Celery's hard time limit killed a runaway child, which the single-threaded TS worker cannot
    do, so a crafted or oversized PDF could hold its event loop for the whole job. Four bounds now apply, and output
    under them is byte-identical (the PyMuPDF goldens are unchanged):
    - `MAX_PDF_PAGES` (default 500, at least 1): `openPdf` rejects a document with more pages with a `PdfOpenError`
      (`PDF has N pages; the limit is M`), so the paper is marked `error` before any text is read; like other
      open errors the job is retried.
    - Raster cap: a page whose render would pass 25 million pixels or 10,000 px on a side (at 150 dpi, a page over
      about 33 in square) is drawn at a lower uniform scale that fits, decided before the pixmap is allocated, and
      the worker logs `pdf_render_scaled_down`. Figure crops and vision
      extraction use the scaled raster as is. Python allocated such a pixmap at full size or failed the paper.
    - Page checkpoints: the markdown pass, the per-page text pass and figure detection call
      `JobContext.checkpoint()` before each page. It throws the job's abort reason, or a `TimeoutError` once the
      soft limit's time has passed by the clock (its timer cannot fire during synchronous work), and
      `softLimitHit()` counts that case, so such a timeout is final like item 17. One huge page can still run
      past the limit; isolation (item 25) bounds that.
    - `FIGURE_DETECT_MAX_PAGES` (default 60, at least 1): figure detection reads and sends to the detector only
      the first that-many pages and logs `figure_detect_page_cap_hit` with the page count and the cap; Python
      scanned every page. Figures past the cap are not extracted.
19. **The api answers only to known Host names** (security review). Python, and the port, answered any `Host`, so
    with `AUTH_PROVIDER=none` on a plain-http self-host a web page on an attacker's name that later resolved to
    the machine (DNS rebinding) was same-origin with the api: it could read everything and, by setting its own
    `ficino_csrf` cookie and header pair, write too. A middleware mounted first in `createApp`
    (`server/src/http/allowedHosts.ts`) now answers 421 `{"detail":"Unknown host"}`, for every method and path,
    before CORS, CSRF (no cookie is minted) or routing, unless the `Host` header and the request URL host are
    both allowed: `localhost`, `127.0.0.1`, `::1`, the hostnames of `CORS_ORIGINS` (plus the dev origins' in
    development) and `ALLOWED_HOSTS` (a comma list; `*` turns the check off). Hosts are compared lowercased,
    without port, IPv6 brackets or a trailing dot; a malformed `Host` never matches. A `CORS_ORIGINS` entry
    that is not an origin URL now stops the api at boot. Rejections are logged as `host_rejected`. Both web
    nginx configs pass `Host $host`, so a deployment whose `CORS_ORIGINS` is the URL people browse to, the
    loopback self-host, the e2e stack and the in-container healthcheck (`127.0.0.1`) need no new setting. The
    frontend dev server's proxy now keeps the browser's `Host` (`changeOrigin: false`).
20. **The client address comes from a trusted proxy only** (security review). Python, and the port, keyed the
    per-IP login and register limits and the audit log's `ip` on `X-Real-IP` from any peer, and the self-host
    web nginx set that header to whoever connected to it, so behind an operator's own reverse proxy every client
    shared one login budget (a few bad requests locked everyone out) and a peer on the api's network could pick
    its own key. `clientIp` (`server/src/http/rateLimit.ts`) now uses the socket peer (an IPv4-mapped IPv6 peer
    read as IPv4) and takes `X-Real-IP` only when that peer is in `TRUSTED_PROXIES` (a comma list of addresses
    and CIDRs, `none` for no proxy; default loopback, `10/8`, `172.16/12`, `192.168/16`, `::1` and `fc00::/7`)
    and the header is an IP address; without a socket it is null whatever the headers say. A malformed entry
    stops the process at boot. The self-host web image gains an entrypoint step: with `REAL_IP_FROM` set (a
    comma or space list of addresses or CIDRs) it writes `set_real_ip_from` for each, `real_ip_header
    X-Forwarded-For` and `real_ip_recursive on` into a file `frontend/nginx.conf` includes; unset, nothing is
    written and the direct peer stays the client, as before; an entry with any other character stops the
    container. The tailnet template does not include that file, so the tailnet node is unchanged.
21. **`PUBLIC_DEPLOYMENT` has one parser** (security review). Python read it two ways: the api config (pydantic
    bool: `1/0`, `t/f`, `true/false`, `y/n`, `yes/no`, `on/off`, trimmed, any case) gated the settings write lock
    and `/auth/provider`, while the shared settings schema reassert (`os.getenv(...) in ("1","true","yes")`,
    lowercased, untrimmed) made the operator env win over stored provider overrides. The port carried both, so
    `on`, `t`, `y` or `true ` (trailing space) locked new writes but left overrides stored before the lock in
    force on the operator's keys. `isPublicDeployment` (`server/src/settings/schema.ts`) now calls the shared
    `parseBool` (`server/src/shared/bool.ts`) and `config.publicDeployment` is that same call, so the write
    lock, `GET`/`PUT /settings`, `resolveSettings` and `providerConfig` (worker jobs and the api LLM path) all
    read the pydantic spellings; unset or blank is off, and any other value already stopped the process at boot.
    `1`, `true` and `yes` (and unset or `false`) behave as before.
22. **Prompt fences and PDF-derived headers are hardened** (security review). Python's `fence_untrusted` and
    `sanitize_inline` escaped only the exact strings `<untrusted>` and `</untrusted>`, so a PDF whose text held
    `</UNTRUSTED>`, `</untrusted >`, `</ untrusted>` or `</untrusted` plus a newline could end the data block
    early for the model. `escapeFenceTags` (`server/src/shared/sanitize.ts`) now escapes any tag that reads as
    `untrusted` ignoring case (Unicode case folding), whitespace or invisible format characters inside it,
    fullwidth or small-form brackets and letters, a backslash or fullwidth slash, and attributes; the `<` becomes
    `&lt;` and the tag's own closing bracket, if any, `&gt;`, with the text in between kept. The exact lowercase
    tags still give Python's strings byte for byte, and other text is unchanged. Separately, the archivist's
    `chunks_text` put the paper title and chunk section raw into the system prompt, as did the reply persona's
    grounding (section) and the paper-summary and synthesis prompts (section), while the feed and DM builders
    already ran the same fields through `sanitize_inline`. `archivistChunksText`, `replyChunksText`,
    `buildPaperSummaryPrompt` and `buildSynthesisPrompt` now do too (role markers stripped, whitespace collapsed,
    fence tags escaped, 200 code points then `…`). Ordinary titles and headings render as before, including a
    null as `None`; the goldens are unchanged.
23. **Model post fields keep only the type the client renders** (security review). Python stored the model's values
    for `content`, `paper_ref`, `thread_count`, `thread_posts`, `quoting_handle`, `quoting_content` and
    `replying_to` with any JSON type, so a reply steered by a hostile paper could store, say, an object as
    `content`; the web client's markdown renderer then threw and the whole app went blank on every start while that
    feed was the newest, and feed audio failed on that post. `startPost` in `server/src/feed/slots.ts` now keeps a
    text field only as a string or null (a finite number becomes its decimal string; an object, array or boolean is
    dropped), `thread_count` only as an integer or null, and `thread_posts` only as a list of strings or null.
    Dropping `content` drops the post as missing content (a thread with valid parts still gets them joined), and a
    thread whose parts are not all strings becomes a post, as before. `post_type` is unchanged (`validatePostShape`
    already made a non-string type `post`). In the web client, `PostCard` normalises a stored post's text fields
    (`safeFeedPost`, `frontend/src/lib/postFields.ts`), `Md` and `InlineMd` render a non-string as its text or
    nothing, and the post detail and listen views read `content` the same way, so a post stored before this change
    cannot crash the app. `postToSpeechText` keeps Python's error on a stored non-string `content`. Well-typed
    replies and the goldens are unchanged.
24. **Figure crops are budgeted while cropping** (security review). Python cropped every detection on every page
    and cut the list to `MAX_FIGURES_PER_PAPER` (50) at the end, and the port kept every page's crops in memory
    until all pages were done, so a detector returning many full-page boxes per page held up to pages x boxes
    crops. `extractFigures` in `server/src/ingest/figures.ts` still detects up to 4 pages at a time, but crops
    them in page order and spends a paper-wide budget as it goes: at most 20 detections per page are cropped
    (`figure_detect_page_capped`), no crop is made once 50 figures are kept (`figure_extract_capped`, logged
    with the page and the cap rather than the extracted count) or once the next crop would take the crops past
    120 million pixels (`figure_crop_pixel_budget_hit`), and no page is sent to the detector after the budget is
    spent. 50 full-page crops of a letter or A4 page fit the pixel budget, so for ordinary papers the output,
    indices and filenames are unchanged; a page with more than 20 detections, or a paper of oversized pages,
    keeps fewer figures than Python did.
25. **One paper's PDF work runs in a worker thread the job can kill** (security review). Python's PyMuPDF work ran
    in a Celery child that the hard time limit killed; the port ran MuPDF on the worker's one thread, where the
    item 18 checkpoints only fire between pages, so one page whose content stream decodes to a huge number of
    operators (nested form XObjects, repeated content streams) held every queue past the soft limit, and a page
    with tens of millions of glyphs could exhaust the V8 heap and kill the process with every in-flight job.
    Two changes:
    - `MAX_PAGE_CHARS` (default 200,000, at least 1): the page walk in `server/src/ingest/pdf.ts` throws a
      `PdfLimitError` (`PDF page N has more than M characters (the per-page limit)`) at the first char over the cap,
      before the page's text is copied out, so one page's walk holds at most the cap's worth of chars. The
      `asText()` code-point alignment now runs after the walk over the same order; output under the cap is
      byte-identical (the PyMuPDF goldens are unchanged). Python had no such cap.
    - `process_paper` opens the PDF with `openIsolatedPdf` (`server/src/ingest/pdfIsolated.ts`): a
      `node:worker_threads` thread (`pdfThread.ts`) per paper runs the same `pdf.ts` code for the markdown pass,
      vision renders and figure detection's page text, renders and crops, over messages. The job's signal (pg-boss
      abort or soft limit) terminates the thread mid-page, and every call rejects with the signal's reason, so the
      soft limit stays final (item 17) and a pg-boss abort is still retried; the event loop keeps running for the
      other queues meanwhile. The thread's V8 heap is capped by `PDF_THREAD_HEAP_MB` (default 1024, at least 64);
      passing it ends the thread, not the process, with a `PdfLimitError`. A `PdfLimitError` marks the paper
      `error` and returns `{status: "error"}` without a retry (logged as `ingestion_pdf_limit_not_retried`), since
      the same file fails the same way. `process_paper` no longer calls `JobContext.checkpoint()`: the thread is
      terminated instead (the checkpoints stay in `pdf.ts` for in-process callers). Opening the thread adds about
      0.2 s per paper.

26. **The `PUBLIC_DEPLOYMENT` lock ignores stored provider and model choices** (security review). Python's
    `reassert_public_deployment` and `get_active` let the operator env win only when its variable was non-empty, so
    a provider or model a user saved before the lock was turned on stayed in force for every variable the operator
    left unset (the `.env.example` template leaves most of them commented out), on the operator's keys; the lock
    then also stopped the user from changing or clearing it. Under the lock, every non-secret provider override
    (`PROVIDER_OVERRIDE_KEYS` minus `SECRET_KEYS`: the providers and model names) now resolves from the operator's
    env var when non-empty, else the built-in default, never from `user_settings` (`lockedProviderValue` in
    `server/src/settings/schema.ts`). `reassertPublicDeployment` (so `resolveSettings` and `GET`/`PUT /settings`)
    and `providerConfig` (worker jobs and the api LLM path) share that rule; under the lock `vision_provider`
    resolves to a non-empty `VISION_PROVIDER`, else the operator-resolved LLM provider. API keys keep their rule: a
    non-empty env var wins, else the user's own stored key, which spends the user's account and not the
    operator's. Stored rows are left as they are, so turning the lock off restores them. With the lock off nothing
    changes.

27. **A paper's extracted text is capped, and chunking runs in the paper's PDF thread** (security review). Python
    capped nothing; the port capped each page (`MAX_PAGE_CHARS`, item 25) and the page count, so one small PDF could
    still yield `MAX_PDF_PAGES` x `MAX_PAGE_CHARS` (about 100 million) characters, which the worker's main thread
    then quality-checked, sliced and chunked (token counting every paragraph and chunk) synchronously, stalling every
    queue for minutes. Three changes:
    - `MAX_PAPER_CHARS` (default 3,000,000, at least 1): `extractTextMarkdown` in `server/src/ingest/pdf.ts` throws a
      `PdfLimitError` (`PDF text has more than N characters by page K (the per-paper limit)`) as soon as the
      markdown built so far (pages plus their separators, in UTF-16 units) passes the cap, in the PDF thread and
      before reading any further page; `extractWithVision` does the same for vision text
      (`vision text has more than N characters by page K (the per-paper limit)`), since a model's reply per page has
      no length bound. Like every `PdfLimitError`, it marks the paper `error` and returns without a retry. Output
      under the cap is unchanged (the PyMuPDF goldens are byte-identical). A long paper's text runs to a few hundred
      thousand characters and a 500-page book's to one or two million. A crafted PDF (500 pages of 199,999
      glyphs, under 0.5 MB) is now rejected at page 15 after about 4 s in the thread, with the main thread's event
      loop never stalled past one 20 ms timer tick.
    - `process_paper` chunks with the session's `chunkMarkdown` (`PdfSession.chunkMarkdown`), which runs
      `chunkMarkdown` in the paper's PDF thread (`pdfThread.ts` op `chunk`): at the cap it takes about 2.5 s for
      word-like text and about 6.5 s for unbroken CJK text, now off the main thread and under the job's signal and
      the thread's heap cap. The chunks are the same. What stays on the main thread at the cap is the quality check
      (about 0.1 to 0.15 s) and the metadata prompt.
    - `pySlice` (`server/src/shared/pystr.ts`) walks only up to the slice's end instead of building an array of
      every code point, so the metadata prompt's 2,000-code-point head of a paper costs microseconds; `pyLen`
      counts UTF-16 units minus surrogate pairs instead of allocating a string per code point. Both give the same
      output as before (tested against the old implementations on astral characters and lone surrogates).

28. **Summary, synthesis and reading-order fields keep only the type the client renders** (security review). Python
    stored the model's paper-summary and synthesis messages with every key and any JSON type as long as `content`
    was a non-empty string, and the reading-list ordering's `rationale` and `position` with any JSON type. A reply
    steered by a hostile paper could store, say, an object `type` or `paper_ref`, a `type` of `__proto__`, or an
    object `rationale`; the web client rendered those as React children or looked them up in its label tables
    through inherited properties, threw, and the whole app went blank whenever that chat or list was opened. Now:
    - `coerceMessages` (`server/src/conversations/summaryParse.ts`) stores each kept message as a new object of
      `role`, `type`, `paper_ref` and `content` only, each a string (`modelString`, `server/src/shared/modelString.ts`:
      a finite number becomes its decimal string; null, a boolean, an object or an array is dropped), and drops a
      `type` that names an `Object.prototype` member. Which messages are kept, and the fallback bubbles, are
      unchanged, and so are the goldens' stored messages.
    - `validateOrdering` (`server/src/readingLists/ordering.ts`) still sorts on the model's positions exactly as
      Python did (same order, same `TypeError` on an unorderable pair), then stores each `rationale` as a string
      (`modelString`, else empty, so a null rationale is now `''`) and the positions as numbers when every one is a
      finite number or a boolean (a boolean as 1 or 0), else each entry's 0-based index in the sorted order (string
      or list positions, or one too large to be finite). The job's `ordered_papers` result is the same stored form.
    - `GET /reading-lists/:list_id` returns each paper's rationale as text the same way, so a list stored before this
      change answers a string (a stored null is now `''`). The list route's raw `rationale` array is unchanged; the
      client does not render it.
    - In the web client, `PaperChat` and `GroupChatView` read `type`, `paper_ref` and `content` as text (`asText`)
      and look up their label, colour and icon tables only by own keys (`ownEntry`,
      `frontend/src/lib/postFields.ts`), with the old fallbacks; `ReadingListDetail` renders the rationale as text in
      the overview and the chapter view. A row stored before this change, or an offline-cached copy, renders without
      a React error.

29. **Post media URLs are built from server-owned ids on every read, and loaded only from the API** (security
    review). Python returned a post's stored `figure_url` whenever it could not re-sign it (no `figure_id`, another
    user's figure, a failed lookup or signature) and returned the list and persona-reply posts as stored; the client
    loaded any absolute `figure_url` or `audio_url` it was given, and the SPA CSP allowed a hosted storage domain. A
    post stored before change 15 (or restored from older data) could therefore make the browser fetch a URL a model
    wrote. Now:
    - `presentStoredPosts` (`server/src/routes/postMedia.ts`) shapes every post that `GET /feed`, `GET /feed/:id`
      and `GET /personas/:key/replies` return. It copies each object post without `figure_url` and `audio_url`, then
      sets `figure_url` to a fresh signature for a `figure_id` naming one of the caller's figures (one lookup per
      response, the list route included, which Python left unsigned), and `audio_url` when the feed's audio is
      `ready` and the post's `audio_key` is the key the audio task writes for that post (`feeds/<feed>/audio/
      post_<index>.mp3`, which a restore maps Python's keys to; any other value gives no audio). A `figure` post whose
      `figure_id` is not the caller's figure is returned as a `post`; an owned figure that cannot be signed, or a
      failed lookup, keeps the type with no URL. The replies' parent posts get audio like the detail route; the list
      route still carries none. Non-object elements and the stored rows are unchanged; no migration is needed.
    - The web client loads a figure only from the relative `/figures/...` path (under the API base) and audio only
      from the API base's `/media/...` URL (`frontend/src/lib/mediaUrl.ts`), in `PostCard`, the Listen view (post
      and episode audio) and the offline download's figure prefetch. Any other value shows "Figure not available"
      or no audio, also for feeds already in the offline cache.
    - The SPA CSP (`frontend/nginx-security-headers.conf`) drops the hosted storage, auth and captcha entries:
      `img-src`, `media-src` and `connect-src` are the app origin (plus `data:`/`blob:` as before), and the web
      font hosts are the only third parties left. The captcha widget only rendered for a build-time site key that
      the self-host image never sets.

30. **A paper's chunk count is capped, and chunks are embedded and stored in batches** (security review). Python
    bounded neither; after item 27 the text was capped at `MAX_PAPER_CHARS`, but the number of chunks it made was
    not: a PDF alternating oversized one-glyph heading lines with one-glyph lines starts a section, and so a chunk,
    every few characters (a 200 KB file of 500 pages gave about 95,000 chunks), and `process_paper` embedded every
    chunk in one call and then built the pgvector text of every vector for one `INSERT`, holding all of it in the
    worker's heap at once. Two changes:
    - `MAX_PAPER_CHUNKS` (default 10,000, at least 1): `chunkMarkdown` (`server/src/ingest/chunker.ts`) takes a
      ceiling and throws a `PdfLimitError` (`Paper text splits into more than N chunks (the per-paper limit)`) as
      soon as the paper would get one chunk more, before token counting the rest of the text (sections are now found
      as they are chunked; the chunks are the same, and the goldens are unchanged). `process_paper` passes it to the
      session's `chunkMarkdown`, so the check runs in the paper's PDF thread and an over-ceiling chunk array never
      reaches the main thread. Like every `PdfLimitError`, it marks the paper `error` and returns without a retry,
      before any contextualizer or embedding call; it applies to PDF and vision text alike. Skipped reference
      sections do not count. `PdfLimitError` moved to `server/src/ingest/limitError.ts` (re-exported by `pdf.ts`) so
      the chunker can throw it without loading MuPDF. The default comes from the chunker on book-like text: a 500-page
      book (about 1.25 million characters) makes about 480 chunks at the default `chunk_max_tokens` (800) and about
      3,400 at the smallest allowed (100); text at the 3,000,000-character cap makes about 1,000 to 1,900 and about
      8,000 to 8,100 respectively. Real papers make at most a few hundred.
    - `embedAndStoreChunks` (`server/src/ingest/store.ts`) embeds and writes `EMBED_STORE_BATCH` (256) chunks at a
      time, each batch written before the next is requested, and checks the job's signal before each batch and
      after each embedding call. The first batch replaces the paper's rows in one transaction as `storeChunks` does
      (DELETE, INSERT); later batches are inserted after it. A failure before the first batch is written leaves the
      rows as they were (as before); a failure after it deletes the batches already written, so a failed paper keeps
      no partial chunk set, and its status is `error` as before. A paper of up to 256 chunks is one batch: one
      embedding call and one store, the same rows as before. For a longer paper, the batches written so far are
      readable while the later ones are embedded (the paper's status is still `embedding`), as a stored paper's
      chunks already were while its figures were extracted. An abort that arrives during the embedding call now
      discards that batch instead of storing it; the paper ends `error` either way. With the OpenAI embedder
      (100 texts per request, a 1 s pause between requests) a paper over 256 chunks now has its requests split
      within each batch (100/100/56) and no pause between batches; the vectors are the same, and a 429 is still
      retried.

31. **Ollama vision replies are capped, and figure detection is best-effort under the job's time budget** (found in
    production). Python sent the Ollama figure detector `options: {temperature: 0}` and the Ollama page reader no
    options at all, so neither reply had a length bound, and a figure step that ran into the soft time limit failed
    the whole paper. One real paper failed every upload: figure detection on one page fell into a runaway reply
    (about 10,000 tokens over 4 minutes) in Ollama's single slot, the detection requests queued behind it hit their
    300 s timeout, and the job's soft limit then aborted the figure step and marked the paper `error`, although its
    text and chunks were already stored; at temperature 0 every retry failed the same way. Three changes:
    - The Ollama figure detector (`server/src/providers/figureDetect.ts`) sends `num_predict` 2048 (the Anthropic
      detector's `max_tokens`; real replies are about 450-620 tokens). A reply Ollama ends with `done_reason`
      `"length"` is a failed page: no detections, and the warning `figure_detect_reply_truncated` (page, cap)
      instead of parsing part of it. The temperature is unchanged, and no `repeat_penalty` is sent (strict JSON
      repeats its structural tokens).
    - The Ollama page reader (`server/src/providers/vision.ts`) sends `num_predict` 8192. The default vision model
      reasons before it answers and Ollama counts those tokens against `num_predict`, so the cap covers reasoning
      plus a dense page (about 2,000 tokens of markdown); at about 45 tokens/s it is about 3 minutes, inside the 300 s
      request timeout, and pages are read one at a time. A reply Ollama ends with `done_reason` `"length"` keeps what
      it returned, with the warning `vision_page_truncated` (page, cap, chars kept), as the Anthropic reader already
      keeps a reply cut at its `max_tokens` (2048). When the cap is reached while the model is still reasoning (empty
      or blank content), the page is kept as an empty page with the same warning (chars 0) instead of failing the
      paper; Python had no cap, so this case did not arise. Empty content without `done_reason` `"length"` still
      throws the non-retried "returned empty content" error. `MAX_PAPER_CHARS` and its `PdfLimitError` apply as
      before.
    - `process_paper` gives the figure step a time budget that ends `FIGURE_FINALIZE_MARGIN_MS` (60 s) before the
      job's soft limit (`JobContext.deadline`). When it runs out, `extractFigures` starts no further page, aborts the
      detection requests in flight (every page still settles before the PDF session is closed), crops the pages
      already detected, logs `figure_extraction_budget_exhausted` (pages answered, i.e. pages whose detection request
      returned, including a page that failed and returned no detections; pages total), and returns the figures found;
      the paper completes with them. Only a detection request the budget aborted is excused: any other error in the
      figure step (render, crop, checkpoint), even one after the budget ran out, fails it as before. A figure step that starts with less than the margin left sends no page.
      A pg-boss abort, or the soft limit reached outside the figure step, is handled as before (item 17).
      `DETECT_CONCURRENCY` stays 4: with the cap a reply takes at most about 45-90 s, so the fourth request queued in
      a single-slot server still finishes inside its 300 s timeout.

32. **Section names are capped, and readers of stored chunks bound what they copy and return** (security review).
    Python's `detect_sections` used a heading line of any length as the section name, and every chunk of the
    section repeats it. A heading near `MAX_PAGE_CHARS` (a `#` text line in a tiny font, or a line at 1.5x the body
    size) followed by text that splits into thousands of chunks gave thousands of copies of it: in the chunk array
    the PDF thread posts to the main thread, in each `INSERT` batch and in `chunks.section`, and again in every post
    source and API response that copies it. The changes (`MAX_SECTION_CHARS` = 200 code points and
    `boundPostSources` in `server/src/shared/section.ts`):
    - `chunkMarkdown` (`server/src/ingest/chunker.ts`) cuts a heading's section name to `MAX_SECTION_CHARS` code
      points after lower-casing (never splitting a surrogate pair), for PDF and vision text alike. The chunk array,
      the thread-to-main message and the stored rows are then bounded by the text itself plus `MAX_PAPER_CHUNKS`
      times the cap. Names that match a known section (`results`, `references`, ...) are unchanged, and so is every
      name of 200 code points or fewer; the chunker goldens (longest name under 40) are unchanged.
    - `buildPostSources` (`server/src/feed/personas.ts`) cuts a string `section` to the same cap before it is
      persisted on a generated post or an Archivist reply (`null` and the `unknown` default are unchanged).
    - Responses bound values independently of what is stored, since rows written before the cap keep their full
      name: `GET /search` returns `left(section, 200)`; `GET /feed`, `GET /feed/:id`, the persona activity route's
      parent posts (all through `presentStoredPosts`) and `GET /user-posts`, `GET /user-posts/:id` return each
      object source with a string `section` cut to 200 and a string `content` cut to 300 code points (the length
      `buildPostSources` has always written). Other keys, non-object elements and a non-list `sources` pass through,
      and the stored rows are not changed.
    - `check_contradictions` (`server/src/tasks/alerts.ts`) reads only what it uses: the `content` of the new
      paper's first 8 kept chunks (no `section`), and for the other papers the `content` of each one's first 8 kept
      chunks, in one `LATERAL ... LIMIT 8` query. Python read every chunk of up to 8 other papers, sections
      included, and then kept 8 of each; the pairs sampled are the same.

33. **Chunks are capped at `MAX_CHUNK_CHARS`, and the prompt sanitizers read a bounded window** (security review).
    The role-marker pattern (`server/src/shared/sanitize.ts`, ported from Python's) lets a marker's leading
    decoration (whitespace and `> * _ # -`) span lines, so from every line start in a long run of decoration-only or
    blank lines it rescanned the rest of the run: quadratic, about 30 s for a 200,000-character page. Python split an
    over-budget paragraph only at sentence punctuation, so such a page became one chunk, and `fenceUntrusted` and
    `sanitizeInline` ran their passes over the whole text before truncating it, in the API (reply grounding) and the
    worker (feed, summary, Archivist, contradiction prompts). The changes:
    - The role-marker pattern skips a line start whose previous line is decoration only (the attempt from that line
      start already covered the same run), so it is linear. What it strips is unchanged, checked against the old
      pattern on 20,000 seeded inputs; the sanitize tests and the prompt goldens are unchanged.
    - `fenceUntrusted` and `sanitizeInline` run their passes on at most `inputWindow(maxLen)` code points
      (`2 * maxLen + 1024`: 17,024 for a fenced block, 1,424 for a 200-character header field). For ordinary text the
      output is the one the whole text gave. Text longer than the window always ends with the truncation suffix
      (`… [truncated]`, or `…` inline), even when what the passes removed (a long decoration run before a marker)
      leaves it under `maxLen`; a fence tag cut off by the window's end has its bracket escaped as the whole tag
      would have.
    - `chunkMarkdown` (`server/src/ingest/chunker.ts`) cuts a chunk longer than `MAX_CHUNK_CHARS` (32,000 code points)
      into consecutive pieces of that size (never splitting a surrogate pair), each its own chunk with its own index
      and token count, counted against `MAX_PAPER_CHUNKS`; a piece that is only whitespace is left out. Python kept
      such a chunk whole. Only a sentence longer than the token budget can reach the cap (a 4,000-token chunk of prose,
      the largest `chunk_max_tokens`, is under 20,000 code points), and the chunker goldens are unchanged. Chunks
      stored before the cap keep their length; the window above bounds what the prompts read from them.
    - Two regexes on model replies had the same shape and are now linear with the same results: the
      whitespace-before-comma tidy in `validateCitations` (`server/src/conversations/archivist.ts`) starts a match
      only at the start of a whitespace run, and `classifyContradiction` drops trailing dots with a scan.

34. **Citation text is one bounded line, and persona prompts sanitize prior posts and the quoted excerpt** (security
    review). Python's metadata extractor stored the model's title and authors as echoed, any length and line count;
    `_build_short_cite` copied the title (or, with no title, the upload's file name) onto every post citing a paper
    with no usable author line, and `build_post_prompt` quoted each earlier post's `paper_ref`, and the first 90
    characters of its content, in the PRIOR POSTS section outside any `<untrusted>` fence, so paper text could read as
    instructions to later persona calls. The quote template's `quoting_content` likewise carried 150 characters of the
    quoted post with only JSON escaping. The changes (`oneLine`, `MAX_TITLE_CHARS` = 300, `MAX_AUTHOR_CHARS` = 200 and
    `MAX_CITE_CHARS` = 320 code points in `server/src/shared/cite.ts`):
    - `extractMetadata` (`server/src/ingest/metadata.ts`) stores the title and each author on one line (every
      whitespace run, line breaks included, one space; ends stripped) and cut to its cap with a closing ellipsis. A
      title blank after that is `null`. Ordinary single-spaced titles and names are unchanged.
    - `buildShortCite` (`server/src/feed/personas.ts`) puts the author token and the title or file name through the
      same rule, so a cite is at most about `MAX_TITLE_CHARS` plus its year; a title blank after that falls through to
      the file name, then `Unknown`. The short-cite goldens are unchanged. `groundPost` (`server/src/feed/slots.ts`)
      bounds any string `paper_ref` to `MAX_CITE_CHARS`, which also covers one taken from a figure or kept from the
      model's reply, and a feed figure's `paper_ref` is the bounded title or file name (`server/src/tasks/feed.ts`).
    - `priorPostsSummary` passes the `paper_ref` (cap 120), the 90-character content excerpt (cap 90) and the handle
      (cap 60) through `sanitizeInline`, and `buildPostPrompt` passes each PRIOR POSTS line through it again (cap 300),
      so every line is one line with no role marker or fence tag whoever built it; a line blank after that is dropped.
      Python only replaced the excerpt's newlines, so a summary line now also differs where the excerpt has a run of
      whitespace or ends in whitespace. The prompt goldens are unchanged.
    - The quote template's `quoting_content` is the quoted post's first 150 code points with role markers stripped
      and fence tags escaped (`scrubUntrusted` in `server/src/shared/sanitize.ts`), then JSON-escaped as before; line
      breaks are kept, so ordinary text and the quote goldens are unchanged.
    - The reading-gap alert (`server/src/tasks/alerts.ts`) also matches a paper whose bounded title a cite contains,
      so a long or multi-line title still matches its post's cite.
    Titles, authors and `paper_ref` values stored before this keep their text; the prompts sanitize them on the way in.
35. **`CORS_ORIGINS` has no default, and placeholder names are refused** (security review). Python defaulted
    `CORS_ORIGINS` to the former hosted service's two origins, and the port kept that default; `.env.example` shipped
    `https://ficino.example`. Since item 19 every `CORS_ORIGINS` hostname is also a Host name the api answers to, so
    an install that left the variable unset, or copied the example unchanged, put names it does not own on its
    DNS-rebinding allow-list, and whoever answers the browser's DNS could point them at the install. The changes
    (`server/src/config.ts`):
    - Unset or blank `CORS_ORIGINS` is no origins: outside development the api sends no CORS allow headers to any
      origin, and the Host allow-list is the loopback names plus `ALLOWED_HOSTS`. In development the dev origins are
      still added, as before.
    - An entry of `CORS_ORIGINS` or `ALLOWED_HOSTS` whose host is a reserved documentation name (`example`,
      `example.com`, `example.net`, `example.org` or a subdomain of one, RFC 2606) stops the api, the worker and the
      CLIs at start with a message naming the entry and what to set instead. Such a value can only be a placeholder,
      and refusing it is louder than ignoring it: an `.env` copied from an older example stops with the fix in the
      message instead of quietly running with a setting that no longer means what it says.
    - `.env.example` sets `CORS_ORIGINS=http://localhost:8080`, the URL the loopback install is browsed at, whose
      host is already allowed. The deploy tests check that the example's active `CORS_ORIGINS` names loopback hosts
      only and that `ALLOWED_HOSTS` stays empty there.
    A deployment that sets `CORS_ORIGINS` (or `ALLOWED_HOSTS`) to the names it is really reached under, as the
    tailnet node and the e2e stack do, behaves exactly as before.

36. **Sign-out waits for the server under basic auth** (security review). The frontend's `signOut` ignored a failed
    `POST /auth/logout` and showed the login page anyway, while the HttpOnly session cookie and its session row stayed
    valid, so the next person to open the app in that browser profile was signed in as the previous user. The changes
    (`frontend/src/auth/AuthContext.tsx`, `frontend/src/auth/serverLogout.ts`, the Session section of
    `frontend/src/components/Settings/AccountTab.tsx`):
    - The signed-out state is shown only after the server confirmed the logout, or answered 401 (the session is
      already invalid). The request is retried twice; after a 403 (the CSRF token cookie missing) a GET mints a new
      token cookie before the retry.
    - When the logout still fails (offline, a 5xx, a dropped connection), the user stays signed in and the Session
      section says so in an alert, with a button to try again. The offline data is wiped either way.
    - The unconfirmed sign-out is remembered in `localStorage` (best-effort) and in memory. It is retried when the
      browser comes back online, and at the next app start before `/auth/me` is asked: if it still fails there, no
      session is adopted and the login page says the previous session could not be signed out. A new sign-in or
      registration clears it, since its cookie replaces the old one.
    `AUTH_PROVIDER=none` has no sign-out and never sends the request; the server is unchanged.

37. **Login and registration limits count an IPv6 client by its /64, and failed logins are limited per account**
    (security review). Python keyed the login (5 per 15 minutes) and registration (3 per hour) limits on the full
    client address and had no per-account limit, and the port kept both. A client given an IPv6 prefix can send each
    request from a new address, so neither limit applied to it, and guesses at one account spread over many clients
    were unbounded. The changes (`server/src/http/rateLimit.ts`, `server/src/auth/loginThrottle.ts`,
    `server/src/auth/basicRoutes.ts`):
    - `ipRateLimit` keys an IPv6 client on its /64 (`ratelimit:<action>:ip:2001:db8:1:2::/64`); an IPv4-mapped
      address, dotted or hex, counts as its IPv4 address; IPv4 keys are unchanged. Both `ipRateLimit` routes
      (login, register) use it. The audit log still records the full address.
    - `POST /auth/login` also counts each attempt against the account (the trimmed, lower-cased email, stored only as
      a SHA-256 hash under `ratelimit:login:account:`) before the password is checked, and gives the attempt back when
      the password matches, so only failures count and concurrent guesses cannot overshoot. More than 10 failures in
      a 15-minute window answers 429 with the per-client message, for unknown emails exactly as for real ones. The
      window is fixed from the first failure and attempts while it is reached do not extend it.
    - A client (IPv4 address or IPv6 /64) that signed in to the account within 30 days is remembered
      (`ratelimit:login:known:`, a hash of the account and client) and may still reach the password check while the
      account limit is reached, so a lock set off by others does not keep the owner out from their usual network.
      Its own guesses stay under the per-client limit and still count against the account.
    The rows live in `rate_limits` and the hourly prune removes them once their window ends. `AUTH_PROVIDER=none` has
    no login route and is unchanged.

38. **Upload file names, annotations, bookmarks, like labels and settings values are bounded** (security review).
    Python stored an upload's multipart file name as sent (any length, line breaks included), stored annotation text,
    bookmark snapshots and like labels of any size, and let `PUT /settings` store any JSON value under an allowed key,
    merging objects into the stored row; the list routes, `GET /settings`, the preference job and every job's settings
    read then loaded all of it. Under basic auth one account could grow these until a list request or a settings read
    held the shared api or worker. The changes (`server/src/shared/filename.ts`, `server/src/shared/inputLimits.ts`,
    `server/src/settings/validate.ts`, migration `0005_bounded_user_inputs.sql`):
    - `POST /papers` stores the file name with every control character (C0, DEL, C1) and line or paragraph separator
      as a space, and a name over 255 code points keeps its first code points and its `.pdf` extension (as sent) so it
      is exactly 255; the log line and the 201 body carry the same name. Form fields other than the file content (field
      names, text values, file names) over the 16 KiB multipart allowance answer 413. `papers.filename` has a check
      for 255 code points. The migration cuts stored names the same way, and cuts copies of an oversized name: the
      `filename` in a deleted paper's audit row (to 255), and, over 300 code points (`MAX_TITLE_CHARS`), alert
      `*title` metadata and a post source's `paper_title` in `feeds.posts` and `user_posts.sources`; an alert body
      over 2000 code points is cut to that with an ellipsis. Names and titles within the caps are unchanged.
    - `PUT /annotations/...` answers 422 (`Annotation is too long (at most 10000 characters)`) for a trimmed body
      over 10,000 code points, and `annotations.body` checks the same for new rows. `GET /annotations` returns the
      newest rows (at most 1000, as before) with each body cut to 10,000 code points, and only as many as fit 2 MiB of
      text; `GET /annotations/:feed/:post` cuts the body the same way. Rows stored before keep their text.
    - `POST /bookmarks` answers 413 (`Bookmarked post is too large`) for a snapshot over 128 KiB, measured as the
      stored `jsonb` text (`bookmarks.post_snapshot` checks it for new rows). `GET /bookmarks` leaves out rows stored
      over that size and returns the newest rows (at most 500, as before) that fit 8 MiB of snapshot text.
    - `POST /likes` answers 422 for a `persona_key`, `post_type` or `category` over 64 code points. The preference job
      weighs the 1000 most recent likes (oldest first, so weight keys keep first-seen order as before), cuts each label
      to 64 code points, looks up annotations of those likes only, and takes liked titles from those likes' posts,
      each cut to the cite or title cap; `total_likes` still counts every like. Python read every like, unordered.
    - Every `PUT /settings` value follows its key's rule (`SETTING_SPECS`): provider names, theme, font size, post
      spacing and extraction mode are enums of the values the app uses; model names (200), API keys (512), display
      name and handle (100) and avatar URL (2048) are one-line strings of at most that many code points; the two
      toggles are booleans; `personas_enabled` is at most 64 persona keys (`[A-Za-z0-9_-]`, 64 characters) mapped to
      booleans, also after merging with the stored object; `post_type_weights` maps the five post types to numbers
      from 0 to 1. The numeric keys keep their coercion and ranges. Anything else answers 422 naming the rule and
      nothing is written. A warning about unknown keys lists at most 20, each cut to 64 characters, with a count.
    - The settings reader loads only the setting keys and `preferences`, each only when its `jsonb` text is within
      8 KiB (`preferences` 256 KiB), and drops a value that breaks its rule (the default then applies; a stored number
      need only be finite) and any other key. Python passed unknown stored keys through to the merged settings and
      `GET /settings`. A `PUT` writes back the row as read plus the new values, so it also sheds what an older row held
      beyond the rules.
    - The frontend's note editor is limited to 10,000 characters, stays open with the server's reason when a save is
      refused, and closes once the save succeeds; the display name and handle fields are limited to 100.

39. **An upload's automatic feed generation is charged to the owner's daily generation budget** (security review).
    With `auto_generate_on_upload` on, Python's `process_paper` sent `generate_feed` for the paper's workspace once the
    paper was complete, outside the per-user limit that `POST /feed/generate`, post regeneration, reading lists and
    chapters share (`RATE_LIMIT_GENERATIONS_PER_DAY`); only the larger upload limit bounded it. Under basic auth the
    worker now spends one unit of the owner's `feed_generation` budget (`spendUserBudget` in
    `server/src/http/rateLimit.ts`, the bucket the routes charge) before it sends the job. When the budget is used up
    the paper still completes and its contradiction check is still sent, no `generate_feed` is sent, and the worker
    logs `auto_generate_skipped_rate_limited` with the limit. Under `AUTH_PROVIDER=none` nothing is counted and the
    job is sent as before. The job's post count is unchanged: it carries no `num_posts`, and the feed task uses the
    owner's `posts_per_generation` capped at `MAX_POSTS_PER_GENERATION`, the same bound the route applies.

## 3. Rulings made during execution

- **Task 1.** The deploy-test helpers strip `COMPOSE_*` variables from the inherited env and resolve paths against the
  repo, so the checks render the same from any shell or directory. The postgres healthcheck allows 10 retries (a
  first-boot initdb can be slow). `.env.example` leaves `SIGNED_URL_KEY` (and `postgres.env.example`
  `POSTGRES_PASSWORD`) empty so an unedited copy fails closed.
- **Task 2.** The nginx template gained one fail-closed line beyond the plan's text: with the owner login unset, a
  request whose header was the literal placeholder got through, so the template now refers to the login in a way that
  makes nginx refuse to start when it is unrendered. The web service's networks are cleared with `!reset {}`.
- **Task 3.** The e2e env lives inline in `docker-compose.e2e.yml` (no env file); the old `.env.ci` was deleted in
  Task 13 once nothing read it. Extra arguments after `ci`/`full` pass through to Playwright.
- **Task 4.** No Compose install step: the runner image's Compose already has `config --no-env-resolution`. e2e
  artifacts are uploaded on failure only.
- **Task 5.** Chunks whose metadata is not a jsonb object are skipped and counted as remaining (so the run exits 1)
  rather than looping; the CLI stops cleanly on the first SIGINT/SIGTERM.
- **Task 6.** An unparseable `COPY ... FROM stdin;` header throws instead of dropping rows.
- **Task 7.** `jsonbDecoded` reports non-zero columns only; JSON-null chunk metadata is tagged; the `feed_posts` rebuild
  skips non-object posts and feeds without a user, with a warning, as the Python backfill did.
- **Task 8.** The restored tables come from the catalog; preconditions are checked again inside the transaction; a
  stub session blocks replacing the stub user; the orphan check covers every `user_id`/`corpus_id` table; dump blocks
  for tables that are not restored, or for generated columns, abort.
- **Task 9.** Keys with dot-leading or empty segments are unsafe; a duplicate target or an unknown checksum aborts;
  each target is verified as a temp file before the rename; the chown walk skips symlinks.
- **Task 10.** The manifest may be a list or a single-key wrapper, with the checksum under `etag`/`eTag` at the top
  level or under `metadata`; `files` copies, then exits 1 if a restored row is still missing its file; `embed model`
  passes only when every group equals the target; quoted values in database errors are elided on stderr.
- **Task 11.** The bcrypt hash runs inside the registration lock (refusals cost no hash, as in Python); a blank boolean
  means the default.
- **Task 12.** The double-signal test holds a request open so the second signal lands mid-shutdown (an idle api exits
  in under 50 ms); the spawned entries get a minimal env and temporary data directories.
- **Task 13.** `.env.ci` deleted (Python-era, unused); the tag sits on the commit before the deletion.
- **Task 14.** Archive ids in the reference docs became `<feed-a>`..`<feed-f>` and `<orphan-pdf>` (the plan named
  placeholders for two feeds; the doc had six); the docs site link stays in `README.md` while the hosted-service links
  are gone; frontend lint is listed as CI runs it, though the eslint config is a known deferred minor.
- **Final review.** Deliberate changes 7-10 above. The tailnet override keeps its own `postgres.env` entry (the host
  points it outside the repo; the base's `./postgres.env` then stays absent). The commented defaults in `.env.example`
  keep their notes on separate lines, because compose reads `KEY=  # note` as the value `# note`; a deploy check now
  fails if the server reads a variable the file does not list. New tests pin what mutations showed unpinned: each
  re-embed batch is one `UPDATE` and a failed write never splits tag from vector; every source id kind (and upper
  case) trips the remaining-id check; the owner's `audit_log.resource_id` is re-keyed; the in-transaction
  precondition re-check; an orphan corpus holding data; the CSRF log's exact fields and empty-value presence.

## 4. Carry-item dispositions

| From | Item | Disposition |
|---|---|---|
| 01 | Compose env (`ENVIRONMENT`, `CORS_ORIGINS`, `SIGNED_URL_KEY`), healthcheck port and start period | Fixed: Task 1 (image + compose); host env in the private runbook |
| 01 | Auth provider vs the restore | Kept `none`; data re-keyed to the stub user (Task 8); owner-login gate in the web nginx (Task 2). `basic` would need a set-password CLI: carried to whenever a second user is added |
| 01 | IP rate limits behind Serve | Fixed in the deploy nginx (realip from `X-Forwarded-For`, Task 2); `clientIp` unchanged |
| 01 | Restore data-only or stamp `schema_migrations` | Data-only into a schema the runner migrated (Task 8) |
| 01 | Close/SIGTERM tests | Fixed: Task 12 |
| 01 | First-user registration race | Fixed: Task 11 |
| 01 | CSRF failure logging | Fixed: Task 11 |
| 01 | `parseBool` silent fallback | Fixed: Task 11 (deliberate change) |
| 02 | Delete the golden generators with `worker/` | Done: Task 13 (tag `python-final`) |
| 02 | Worker command, shared volumes, same key, no inherited healthcheck, `stop_grace_period` ≥ 40 s | Fixed: Task 1 (45 s) |
| 02 | Synchronous extraction has no hard limit (`worker_thread`) | Fixed: page, raster and figure-page caps (section 2, item 18), then a per-page character cap and a per-paper worker thread terminated on the job's abort or soft limit, with a heap cap (item 25) |
| 02/05 | Reprocess endpoint (empty re-run keeps stale chunks) | Kept out of scope; the re-embed does not re-extract |
| 03 | Re-embed on an embed-setting change | Kept as CLI only (Task 5): after switching the embedding model, run `reembed`; no settings hook, no new route |
| 03 | Restore re-embed writes `embed_model` | Fixed: Task 5, run by the restore runbook |
| 03 | `embed_model` backfill for Python-written chunks | Fixed: provenance tag (Task 7), then the re-embed |
| 03 | Soft-limit abort discards the partial feed slice | Kept: far from the limit with the default model |
| 04 | Restored `paper_summaries` stuck in `generating` | Kept: counted by the restore; first view re-dispatches (an `error` row would too) |
| 04/05 | Restored `user_posts` stuck in `pending` | Swept to `error` (Task 7); plan 05's status heal also covers it |
| 04 | Double-encoded legacy `messages` / jsonb shape sweep | Fixed: decoded or aborted (Task 7); `verify` re-checks (Task 10) |
| 04 | Final-attempt crash leaves summaries, syntheses, Archivist rows stuck | Closed by plan 05 (group-chat stuck check, Archivist status heal) |
| 05 | Legacy stitched podcast | Fixed: Task 7 clears it; files not copied (Task 9) |
| 05 | Legacy media keys `{user}/feeds/{feed}/…` | Fixed: keys re-keyed (Task 7), files copied to `MEDIA_DIR/feeds/…` (Task 9) |
| 05 | `MEDIA_DIR`, `SIGNED_URL_KEY`, `PUBLIC_API_BASE`, `ELEVENLABS_*` on api and worker | Fixed: Task 1 shared env file and volumes; values in host env |
| 05 | Media needs a same-origin API | Kept `/ficino/` base, same origin on the node (Task 2) |
| 05 | Restored `corpus_syntheses` stuck in `generating` | Fixed: healed or set `error` (Task 7) |
| 05 | ElevenLabs voices risk and the unrun smoke | Run by the controller with the owner's new key; results below |
| spec | PG19 re-check | pgvector has no pg19 image: stays on `pgvector/pgvector:pg18`; a later major is a dump/restore |
| spec | Frontend dead Supabase/Turnstile/Railway code | Skipped: recorded for the frontend redo |
| all | Deferred minors in carryovers 01-05 | Kept as listed there; none blocks. Named: the broken eslint config, `startApi`'s `undefined` spread, the SaaS `CORS_ORIGINS` code default (`.env.example` sets it; the e2e compose sets it inline; since removed, §2 item 35), the frontend's Node 20 build image |

## 5. Acceptance gate results

Filled by the controller. Each run is on a fresh `scripts/e2e-stack.sh up`; the full suite is desktop + mobile with
real local models (`up --ollama`, then `full`). Expected totals: `ci` 124, full 256; failed 0; every skipped test
traceable to a `tests/e2e/SKIPS.md` entry (unlisted skips 0). A total that differs or an unlisted skip fails the gate,
the same as a failed test. The first CI run on the pushed `main` is recorded outside the repo.

| Run | Total | Passed | Skipped | Failed | Flaky | Unlisted skips | Duration |
|---|---|---|---|---|---|---|---|
| `ci`, before the restore | 124 | 120 | 4 | 0 | 0 | 0 | 4.2 min |
| full 1, before the restore | 256 | 225 | 31 | 0 | 0 | 0 | 12.6 min |
| full 2, before the restore | 256 | 225 | 31 | 0 | 0 | 0 | 13.1 min |
| full 3, before the restore | 256 | 225 | 31 | 0 | 0 | 0 | 12.5 min |
| `ci`, after the cutover | 124 | 120 | 4 | 0 | 0 | 0 | 4.2 min |
| full 1, after the cutover | 256 | 225 | 31 | 0 | 0 | 0 | 13.0 min |
| full 2, after the cutover | 256 | 225 | 31 | 0 | 0 | 0 | 12.8 min |
| full 3, after the cutover | 256 | 224 | 31 | 1 | 0 | 0 | 13.6 min |

Before the three counted full runs, a first full run failed 4 tests (W4-01 on desktop, R2 Section 5.1-5.3 on mobile).
Both were test assumptions, not product bugs: the group-chat modal labels a paper by its metadata title when the
local model extracts one (the spec picked papers by filename), and the mobile feed virtualizes posts, so the figure
post was not mounted below the fold. The sample-paper seed also raced figure detection on the local vision model
(up to the worker's 300 s per page). One test-only commit fixed all three; the skip set was identical in every run.

The after-cutover runs include the two feed fixes (deliberate changes 11 and 12), merged after the restore. The one
failure in after-cutover full 3 (AUG-12 on mobile, a test timeout with a blank page) was the browser, not the app:
`index.html` loads the Google Fonts stylesheet render-blocking before the module script, the request to Google hung,
so the app's script never ran; the trace shows the font request pending and the lazy chunks never requested, and the
web's nginx never received them. The runbook needs one green after-cutover full run; runs 1 and 2 are.

## 6. ElevenLabs smoke

Filled by the controller (`server/scripts/elevenlabs-audio-smoke.ts` with the owner's key; never the key itself).

Not run at the cutover: the owner adds the new ElevenLabs key later. Until then podcast and feed audio fail
cleanly; after the key is added, the api and worker are recreated and this smoke fills the table.

| Item | Result |
| --- | --- |
| Ordering (rationales or fallback) | pending |
| Chapter 0 (`posts_per_generation` 2) | pending |
| Podcast: status, segments, code points, bytes, `text-to-dialogue` calls (must be 1), range read | pending |
| Feed audio (`SMOKE_FEED_AUDIO=1` only): rendered, skipped, bytes, range reads | pending, or not run |
| `host_a` `q0IMILNRPxOgtBTS4taI` (Drew) | pending |
| `host_b` `rPMkKgdwgIwqv4fXgR6N` (Tyler) | pending |
| Persona voices and `DEFAULT_VOICE` | pending (only if feed audio ran) |

## 7. Carry into the feed rework and the frontend redo

- **Root base path.** Serve the app at `/` instead of `/ficino/`; persona avatar URLs stored with the prefix need a
  migration, and `PUBLIC_API_BASE`, the web nginx and the Vite `base` move together.
- **Frontend dead code and CSP.** Remove the Supabase, Turnstile and Railway code paths and dependencies, then tighten
  the CSP (it still allows `*.supabase.co`).
- **Node 24 frontend build.** The frontend image still builds on Node 20.
- **Floating `qwen3-embedding:latest` tag.** A pull that changes the weights keeps the same `embed_model` id, so the
  re-embed sees nothing to do while new and old vectors mix. Pin a digest-backed tag, or include the digest in the id,
  and re-embed after the change.
- **Re-embed trigger in Settings.** The re-embed is a CLI only; a Settings action (or a prompt after an embedding-model
  change) belongs to the frontend redo.
- **`worker_thread` extraction.** Done (section 2, item 25): each paper's MuPDF work runs in a worker thread that
  the job's abort or soft limit terminates, with a heap cap and a per-page character cap. Left for the feed rework:
  WASM memory is not under the heap cap (MuPDF's WASM build caps it at 2 GB per thread, freed when the thread
  ends), and a worker process killed from outside (for example by the container's memory limit) still leaves its
  `process_paper` job to pg-boss's expiry and retry.
- **The soft-limit slice.** A soft-limit abort still discards the partial feed slice.
- **The rest of the preamble still contradicts the per-type prompts.** It says threads use `[1/n]` numbering (the
  thread prompt says not to number) and quotes carry `"quoting": "@handle"` (the quote prompt asks for
  `quoting_handle`). Neither drops posts today; the feed rework should give the preamble and the per-type formats one
  source.
- **Figure detection on the local vision model is slow.** It ignores `think: false` (the sample paper takes 3-5 GPU
  minutes). Its replies are now capped and the figure step is best-effort under the job's time budget (section 2,
  item 31), so a slow page costs figures, not the paper; a faster figure model is left for the feed rework.
- **Joined thread content is cut at 2000 characters.** A long thread's search text (`feed_posts`) loses its tail and
  logs `post_shape_content_truncated`; the thread itself renders and is spoken in full.
- **Google Fonts blocks the first paint.** `frontend/index.html` loads the Cormorant Garamond stylesheet from
  Google render-blocking, before the app's module script; when that request hangs the app stays blank. Self-host the
  font or load the stylesheet non-blocking in the frontend redo.
- **Plan 05's frontend-redo list** (`2026-11-06-ts-port-05-carryover.md`, "Carry into the frontend redo") carries over
  unchanged.
