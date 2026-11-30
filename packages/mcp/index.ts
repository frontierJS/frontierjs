// @frontierjs/mcp — an MCP surface for a FrontierJS app, derived from the seed.
//
// Two halves. `mcp()` mounts the endpoint inside the API that is already
// running; `projectTools()` is what it serves — the tool list one standing may
// see, and what graded each answer.

export { mcp }      from './src/plugin.ts'
export type { AnswerOptions, McpOptions } from './src/plugin.ts'

export { projectTools, resolveModel, schemaViews, defaultClass } from './src/projection.ts'
export type {
  Projection, Tool, Withheld, Verdict,
  ToolInput, InputSource, SchemaViews,
  ServiceShape, ModelDef, ModelGate, DeclaredTransition,
} from './src/projection.ts'
