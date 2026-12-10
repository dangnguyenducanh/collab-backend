import { migrate } from "../src/server/migrate.js";
import { dbUrl } from "./helpers.js";

// Make sure the schema exists in the compose Postgres before any test runs.
export default async function setup() {
  await migrate(dbUrl());
}
