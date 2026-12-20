// Workflow runs subagents whose tools go through their own permission checks,
// so the generic fallback prompt is sufficient for the workflow call itself.
export { FallbackPermissionRequest as WorkflowPermissionRequest } from '../../components/permissions/FallbackPermissionRequest.js'
