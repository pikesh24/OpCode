import 'dotenv/config'
import { z } from 'zod'

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  PISTON_URL: z.url().default('http://localhost:2000'),
  CLIENT_ORIGIN: z.url().default('http://localhost:5173'),
})

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
  // Refusing to boot beats booting with a bad PISTON_URL and turning every
  // execution into a 503 that looks like Piston is down.
  console.error('Invalid environment:', z.flattenError(parsed.error).fieldErrors)
  process.exit(1)
}

export const config = {
  ...parsed.data,
  PISTON_URL: parsed.data.PISTON_URL.replace(/\/+$/, ''),
} as const
