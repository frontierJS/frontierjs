#!/usr/bin/env bun
// cli/src/main.js -- `workbench` on a command line.
//
//   bun run --silent cli:key | bun cli/src/main.js login --api-key -
//   bun cli/src/main.js chat rooms

import config   from '../config/cli.config.js'
import { main } from '@frontierjs/mcp/client'

await main({ ...config, routes: new URL('./routes/', import.meta.url) })
