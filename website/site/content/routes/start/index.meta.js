// site/content/routes/start/index.meta.js — the Start page's samples.
//
// Copied out of runs on 2026-12-23 in an empty HOME, because that is the machine
// a newcomer has. Two edits, both said on the page: long paths are shortened and
// lines are left out.

import { block, sniff } from '../../data/code.js'

const SAMPLES = {
  INSTALL: `curl -fsSL https://frontierjs.com/install.sh | sh`,

  CREATE: `fli new my-app
cd my-app`,

  RUN: `fli dev`,

  SCAFFOLD: `$ fli scaffold Book --fields "title:string author:string isRead:boolean"
✓ Appended model        schema.lite
✓ Created service       api/src/services/books.service.ts
✓ Created resource      web/src/resources/Book.mesa
✓ Created route/list    web/src/routes/books/index.mesa
✓ Created route/create  web/src/routes/books/create.mesa
✓ Created route/edit    web/src/routes/books/[id].mesa

$ fli db:migrate
✓ Migration created and applied: db/migrations/main/20261224022832_migration.sql`,

  MODEL: `model Book {
  id        Int       @id
  title     String
  author    String
  isRead    Boolean
  createdAt DateTime  @default(now())
  updatedAt DateTime  @updatedAt

  @@gate(0.4.4.6)
}`,

  REFUSED: `$ curl -X POST localhost:8100/api/books \\
    -H 'content-type: application/json' \\
    -d '{"title":"Emma","author":"Jane Austen","isRead":true}'
{"type":"about:blank","title":"Unauthorized","status":401,"detail":"Authentication required","kind":"unauthenticated","retryable":false}`,
}

const LANGUAGE = { MODEL: 'lite' }

export async function load() {
  return {
    samples: Object.fromEntries(Object.entries(SAMPLES).map(
      ([n, src]) => [n, block(src, LANGUAGE[n] ?? sniff(src))])),
  }
}
