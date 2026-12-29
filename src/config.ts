import { z } from "zod";
export function validateConfig(env = process.env) {
  const result = z.object({
    PORT:z.coerce.number().int().min(1).max(65535).default(3000),
    USE_MOCK_MCP:z.enum(["true","false"]).default("true"),
    SWIGGY_MCP_TIMEOUT_MS:z.coerce.number().int().min(100).max(120000).default(15000),
    SWIGGY_MCP_MAX_RESTAURANTS:z.coerce.number().int().min(1).max(10).default(10),
    SWIGGY_MCP_URL:z.string().url().optional(),
    SWIGGY_MCP_REDIRECT_URI:z.string().url().optional(),
  }).safeParse(env);
  if (!result.success) throw new Error("Invalid configuration fields: " + result.error.issues.map(i=>i.path.join(".")).join(", ") + ". See .env.example.");
  return result.data;
}
