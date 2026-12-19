import { defineConfig } from 'drizzle-kit'

// drizzle-kit loads .env itself and keeps a DATABASE_URL already set
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db.schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL! },
})
