import { migrate } from "../src/server/migrate.js";
import { dbUrl } from "./helpers.js";

// Make sure the schema exists in the compose Postgres before any test runs.
export default async function setup() {
  if (process.env.SKIP_MIGRATE === "1") return; // scripts/mutation-nolock.sh runs against a deliberately broken function
  await migrate(dbUrl());
}
