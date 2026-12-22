/**
 * Findings from the 2026-09-11 security review, pinned so they stay fixed.
 *
 * Nick asked for a review of everything after the first tablet went live in a
 * restaurant. Four things came out of it, and each has assertions here. The
 * point is not that these particular lines are right; it is that the same
 * class of mistake gets caught next time instead of re-found by reading.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { throwawayPostgres } from "./lib/throwaway-postgres";

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/**
 * The same file with comments stripped.
 *
 * Three assertions in the first draft of this file failed against prose - one
 * of them against a comment that deliberately quotes the vulnerable line it
 * had just replaced. A security test that cannot tell code from an
 * explanation of code gets deleted, or worse, gets the explanation deleted.
 */
const code = (p: string) =>
  src(p)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "");

const migrations = readdirSync(new URL("../db/migrations/", import.meta.url))
  .filter((f) => f.endsWith(".sql"))
  .sort();
const allSql = [src("db/schema.sql"), ...migrations.map((f) => src(`db/migrations/${f}`))].join("\n");
/** The statements without their comments: a rollback quoted in a comment is not a grant. */
const sqlCode = allSql.replace(/--.*$/gm, "");

/** Every .ts/.tsx file under a top-level folder, as repo-relative paths. */
function sourceFiles(dir: string): string[] {
  return readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : []
  );
}

console.log("the stored tablet password is not readable by a tablet:");

test("SELECT on the password column is revoked from client roles", () => {
  // THE FINDING. Migration 026 stored the password and claimed the table was
  // "RLS on with no policies". It is not - db/schema.sql grants:
  //   restaurant_users_select ... using (is_admin() or belongs_to_restaurant(..))
  // so every signed-in restaurant session could read its own rows, and since
  // 026 those rows held the password in plain text. Anyone who could reach a
  // browser console on a signed-in kiosk could ask PostgREST for it.
  //
  // RLS cannot express the fix: a policy admits or denies a ROW, and every
  // other column on these rows is legitimately visible to that restaurant.
  //
  // THE SECOND FINDING (2026-12-21). This used to look for 027's column revoke,
  // and passed - but a column revoke does nothing while the role holds SELECT
  // on the table, so the password was still readable. The table privilege has
  // to go. What that leaves readable is checked for real at the end of this file.
  for (const t of ["restaurant_users", "print_devices", "print_jobs", "monitored_inboxes"]) {
    const revoke = new RegExp(`revoke select on table [^;(]*\\b${t}\\b[^;(]*from [^;]*\\banon\\b[^;]*\\bauthenticated\\b`, "i");
    assert.match(sqlCode, revoke, `${t}: table SELECT must be revoked from anon and authenticated`);
  }
});

test("clients are granted back exactly the columns signed-in code reads", () => {
  const grants = [...sqlCode.matchAll(/grant\s+(select|all)\b\s*(\([^)]*\))?\s*on\s+(?:table\s+)?([^;]*?)\s+to\s+([^;]*);/gi)]
    .filter((g) => /\b(restaurant_users|print_devices|print_jobs|monitored_inboxes)\b/.test(g[3]!) && /\b(anon|authenticated|public)\b/i.test(g[4]!))
    .map((g) => `${g[3]} ${g[2] ?? "(ALL)"} to ${g[4]}`);
  assert.deepEqual(grants, ["restaurant_users (restaurant_id, auth_user_id) to authenticated"]);
});

test("no signed-in client reads those tables beyond the granted columns", () => {
  // Every file that touches one of the four tables either uses only the service
  // role, or is lib/authz.ts. A new session-client read fails here, not on a tablet.
  const tables = /\.from\(\s*["'](restaurant_users|print_devices|print_jobs|monitored_inboxes)["']\s*\)/g;
  const embeds = /\b(restaurant_users|print_devices|print_jobs|monitored_inboxes)\s*(![a-z_]+)?\(/;
  const session: string[] = [];
  for (const f of ["app", "lib", "components"].flatMap(sourceFiles)) {
    const text = code(f);
    for (const m of text.matchAll(tables)) {
      const before = text.slice(0, m.index).trimEnd();
      // The client the call hangs off: supabaseAdmin(), adminOf(), or a variable.
      const client = before.match(/([A-Za-z_][A-Za-z0-9_]*)(\(\))?$/)?.[1] ?? "unknown";
      const isAdmin =
        /^(supabaseAdmin|adminOf)$/.test(client) ||
        new RegExp(`\\b${client}\\b\\s*(:\\s*[^=;]+)?=\\s*([a-z.]+\\s*\\?\\?\\s*)?(supabaseAdmin|adminOf)\\(\\)`).test(text);
      if (!isAdmin) session.push(`${f} ${m[1]} via ${client}`);
    }
    if (embeds.test(text.replace(/\.from\([^)]*\)/g, "")) && /select\(/.test(text)) {
      assert.match(text, /supabaseAdmin\(\)/, `${f} embeds one of the four tables without the service role`);
      assert.doesNotMatch(text, /supabaseBrowser\(|supabaseServer\(/, `${f} embeds one of the four tables and also has a session client: check which one, then pin it here`);
    }
  }
  assert.deepEqual(session, ["lib/authz.ts restaurant_users via supabase"]);
  assert.match(code("lib/authz.ts"), /\.from\("restaurant_users"\)\s*\.select\("restaurant_id"\)\s*\.eq\("auth_user_id", user\.id\)/);
});

test("RLS being enabled is not mistaken for protecting a column", () => {
  // test-schema-check.ts asserts every table has RLS enabled. That check
  // passed for the whole window this hole was open, because RLS *was*
  // enabled - it simply does not do what 026's comment claimed. Stated where
  // the next person adding a sensitive column will read it.
  assert.match(
    src("db/migrations/027_password_column_not_readable_by_clients.sql"),
    /RLS alone does NOT protect it/
  );
});

console.log("\nshared secrets:");

test("the monitor endpoint fails closed when its secret is unset", () => {
  // It failed OPEN. `Bearer ${process.env.CRON_SECRET}` with the variable
  // unset is the literal string "Bearer undefined", so sending exactly that
  // header authenticated - to an endpoint that sends SMS.
  const route = code("app/api/monitor/check/route.ts");
  assert.doesNotMatch(route, /!==\s*`Bearer \$\{process\.env\.CRON_SECRET\}`/);
  assert.match(route, /if \(!expected\)/);
  assert.match(route, /status: 503/);
});

test("the Gmail poll endpoint fails closed when its secret is unset", () => {
  // Found 2026-09-15: the identical fail-open the review fixed in the monitor
  // cron was still sitting in the Gmail poll, which reads restaurant inboxes
  // through stored OAuth tokens. The review fixed the route it was reading and
  // never grepped for the pattern, which is what the assertion below now does.
  const route = code("app/api/gmail/poll/route.ts");
  assert.doesNotMatch(route, /!==\s*`Bearer \$\{process\.env\.CRON_SECRET\}`/);
  assert.match(route, /if \(!expected\)/);
  assert.match(route, /status: 503/);
});

test("no route anywhere compares against an interpolated env secret", () => {
  // The per-route assertions above only cover routes someone thought to list.
  // This one catches the next copy of the pattern wherever it lands, which is
  // how this bug survived the review that fixed its twin.
  const walk = (dir: URL): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? walk(new URL(`${e.name}/`, dir))
        : e.name.endsWith(".ts") || e.name.endsWith(".tsx")
          ? [new URL(e.name, dir).pathname]
          : []
    );
  const appRoot = new URL("../app/", import.meta.url);
  const repoRoot = new URL("../", import.meta.url).pathname;
  for (const abs of walk(appRoot)) {
    const rel = abs.slice(repoRoot.length);
    assert.doesNotMatch(
      code(rel),
      /`Bearer \$\{process\.env\./,
      `${rel} compares a secret against an interpolated env var - unset, that is the string "Bearer undefined"`
    );
  }
});

test("every shared secret is compared in constant time", () => {
  // constantTimeEquals already existed here and was used by exactly one of
  // the shared-secret checks. One helper with one caller is not a convention,
  // it is an accident waiting to be repeated - and it was repeated: the review
  // counted three checks and there were four, the Gmail poll being the one
  // nobody listed.
  for (const f of [
    "lib/crm-auth.ts",
    "app/api/monitor/check/route.ts",
    "app/api/ingest/zuppler/route.ts",
    "app/api/gmail/poll/route.ts",
    "app/api/zuppler/poll/route.ts",
    "app/api/zuppler/push-worker/route.ts",
  ]) {
    assert.match(code(f), /constantTimeEquals\(/, `${f} must not compare a secret with === or !==`);
  }
});

test("the webhook refuses everything when its secret is unset", () => {
  // The guard that was already right, kept: a missing secret denies rather
  // than comparing the presented token against undefined.
  assert.match(code("app/api/ingest/zuppler/route.ts"), /!!secret &&/);
});

console.log("\nthe Android app:");

const manifest = src("android/app/src/main/AndroidManifest.xml");

test("the app's data cannot be copied off the tablet", () => {
  // bubblewrap generates allowBackup="true". The app's data is a signed-in
  // restaurant session on a device left switched on in a public-facing room,
  // and adb backup or Google cloud backup would copy it. A kiosk that signs
  // in once has no use for either.
  //
  // This also catches `bubblewrap update` regenerating the manifest back to
  // the default, which would silently undo it.
  assert.match(manifest, /android:allowBackup="false"/);
  assert.doesNotMatch(manifest, /android:allowBackup="true"/);
  // Android 12+ reads dataExtractionRules; older versions read the two flags.
  assert.match(manifest, /android:dataExtractionRules=/);
  assert.match(
    src("android/app/src/main/res/xml/data_extraction_rules.xml"),
    /<exclude domain="root"/
  );
});

test("it asks for no permission beyond internet and notifications", () => {
  // This reads the SOURCE manifest. The built APK also carries
  // com.pfdworks.orders.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION, which
  // AndroidX injects for its own runtime receivers - it is scoped to this
  // package's own signature and grants nothing outside the app. Verified with
  // `aapt2 dump badging` on the release APK rather than assumed.
  const perms = [...manifest.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    perms.sort(),
    ["android.permission.INTERNET", "android.permission.POST_NOTIFICATIONS"],
    "a wrapper around a website has no business asking for anything else"
  );
});

test("it is not debuggable and does not permit cleartext", () => {
  // Neither is set, which is already correct - both default to false for a
  // release build. Asserted so that adding either cannot pass unnoticed.
  assert.doesNotMatch(manifest, /android:debuggable="true"/);
  assert.doesNotMatch(manifest, /android:usesCleartextTraffic="true"/);
});

console.log("\nsecrets reach neither the repository nor a log:");

test("the signing key is ignored, not committed", () => {
  const ignore = src("android/.gitignore");
  for (const pattern of ["*.keystore", "*.jks", "keystore-password.txt"]) {
    assert.ok(ignore.includes(pattern), `${pattern} must be ignored`);
  }
});

test("the build script never echoes the signing password", () => {
  // The VALUE, not the word. The script legitimately prints the PATH of the
  // password file when it is missing, which is how somebody fixes that.
  for (const line of src("android/build-apk.sh").split(/\r?\n/)) {
    if (!/^\s*echo\b/.test(line)) continue;
    assert.doesNotMatch(line, /\$PW\b|\$\{PW\}/, `echoes the password: ${line.trim()}`);
    // An EXPANSION of those variables. The script prints their NAMES in the
    // help text for when the password file is missing, which is the whole
    // point of that message.
    assert.doesNotMatch(
      line,
      /\$\{?BUBBLEWRAP_\w*PASSWORD/,
      `echoes the password: ${line.trim()}`
    );
  }
});

test("a revealed password is never logged", () => {
  // The VARIABLE being passed, not the word appearing in a message. The
  // store-failure path deliberately reads "login password not stored for" and
  // logs the username beside it, which is the entire value of that line.
  for (const f of [
    "app/api/crm/restaurants/[id]/logins/route.ts",
    "app/api/admin/restaurant-users/route.ts",
  ]) {
    for (const call of code(f).match(/console\.(log|error|warn)\([^;]*\)/g) ?? []) {
      const args = call.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '""');
      assert.doesNotMatch(
        args,
        /\bpassword\b|password_current|\.password\b/,
        `${f}: ${call.slice(0, 90)}`
      );
    }
  }
});

/**
 * What a restaurant's session can really read, asked of a real Postgres that
 * has db/schema.sql and every migration applied, with Supabase's roles and its
 * default "grant everything to anon and authenticated". Reading the SQL is how
 * 027 passed for months while doing nothing.
 */
const GRANTS = "084_client_secret_grants.sql";
const FOUR = ["restaurant_users", "print_devices", "print_jobs", "monitored_inboxes"];
const USER = "00000000-0000-4000-8000-0000000000a1";
const MINE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

async function effectivePrivileges() {
  console.log("\nwhat a signed-in tablet can really read (throwaway Postgres):");
  const db = await throwawayPostgres();
  if ("unavailable" in db) {
    // The checks above still ran. CI must run these too: there it is a failure.
    console.log(`  NOT RUN - no throwaway Postgres on this machine (${db.unavailable})`);
    if (process.env.CI) {
      console.error("  FAIL - CI must be able to check effective privileges");
      process.exitCode = 1;
    }
    return;
  }
  const { client } = db;
  const rows = async (sql: string) => (await client.query(sql)).rows;
  /** Runs one statement as a PostgREST client would: the role, the user's id, and RLS. */
  const as = async (role: string, sql: string): Promise<any[] | string> => {
    await client.query("begin");
    try {
      await client.query(`select set_config('request.jwt.claim.sub', '${USER}', true)`);
      await client.query(`set local role ${role}`);
      return (await client.query(sql)).rows;
    } catch (err) {
      return (err as { code?: string }).code ?? String(err);
    } finally {
      await client.query("rollback");
    }
  };
  const readable = async (role: string) =>
    (await rows(`select table_name || '.' || column_name as c from information_schema.columns
                  where table_schema = 'public' and table_name in (${FOUR.map((t) => `'${t}'`).join(",")})
                    and has_column_privilege('${role}', format('%I.%I', table_schema, table_name)::regclass, column_name, 'SELECT') order by 1`)).map((r) => r.c as string);
  const check = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      passed++;
      console.log(`  ok - ${name}`);
    } catch (err) {
      console.error(`  FAIL - ${name}`);
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    }
  };

  try {
    await client.query(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      create schema auth;
      create table auth.users (id uuid primary key, email text);
      create function auth.uid() returns uuid language sql stable as $f$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $f$;
      grant usage on schema public, auth to anon, authenticated, service_role;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
      create publication supabase_realtime;
    `);
    await client.query(src("db/schema.sql"));
    for (const f of migrations.filter((f) => f < GRANTS)) await client.query(src(`db/migrations/${f}`));
    await client.query(`
      insert into auth.users values ('${USER}', 'a@example.test');
      insert into restaurants (id, name, slug) values ('${MINE}', 'Mine', 'mine'), ('${OTHER}', 'Other', 'other');
      insert into restaurant_users (restaurant_id, auth_user_id, password_current) values ('${MINE}', '${USER}', 'fake-password');
      insert into print_devices (restaurant_id, name, device_key) values ('${MINE}', 'Kitchen', 'fake-key');
      insert into monitored_inboxes (restaurant_id, email_address, gmail_refresh_token) values ('${MINE}', 'i@example.test', 'fake-token');
      insert into orders (restaurant_id, order_number, source) values ('${MINE}', '1', 'test'), ('${OTHER}', '2', 'test');
    `);

    await check("before 084 a tablet session could read the password, a device key and a mailbox token", async () => {
      assert.deepEqual(await as("authenticated", "select password_current from restaurant_users"), [{ password_current: "fake-password" }], "027's column revoke did nothing");
      assert.deepEqual(await as("authenticated", "select device_key from print_devices"), [{ device_key: "fake-key" }]);
      assert.deepEqual(await as("authenticated", "select gmail_refresh_token from monitored_inboxes"), [{ gmail_refresh_token: "fake-token" }]);
    });

    // Twice: it must be safe to run again.
    await client.query(src(`db/migrations/${GRANTS}`));
    await client.query(src(`db/migrations/${GRANTS}`));
    for (const f of migrations.filter((f) => f > GRANTS)) await client.query(src(`db/migrations/${f}`));

    await check("after every migration, exactly two columns of the four tables are client-readable", async () => {
      assert.deepEqual(await readable("anon"), []);
      assert.deepEqual(await readable("authenticated"), ["restaurant_users.auth_user_id", "restaurant_users.restaurant_id"]);
    });

    await check("the secrets are refused, by name and by select *", async () => {
      for (const sql of [
        "select password_current from restaurant_users", "select password_set_at from restaurant_users", "select * from restaurant_users",
        "select device_key from print_devices", "select * from print_devices",
        "select document from print_jobs", "select * from print_jobs",
        "select gmail_refresh_token from monitored_inboxes", "select gmail_access_token from monitored_inboxes", "select imap_password_encrypted from monitored_inboxes",
      ]) {
        for (const role of ["anon", "authenticated"]) assert.equal(await as(role, sql), "42501", `${role}: ${sql}`);
      }
    });

    await check("the tablet still works: its restaurant, its own orders only, and an order update", async () => {
      assert.deepEqual(await as("authenticated", `select restaurant_id from restaurant_users where auth_user_id = '${USER}'`), [{ restaurant_id: MINE }]);
      assert.deepEqual(await as("authenticated", "select name from restaurants"), [{ name: "Mine" }]);
      const orders = await as("authenticated", "select * from orders");
      assert.ok(Array.isArray(orders) && orders.length === 1 && orders[0].order_number === "1");
      assert.deepEqual(await as("authenticated", "update orders set accepted_at = now() returning order_number"), [{ order_number: "1" }]);
    });

    await check("the service role still reads everything", async () => {
      for (const t of FOUR) assert.ok(Array.isArray(await as("service_role", `select * from ${t}`)), t);
    });

    await check("nothing published or viewed depends on the four tables", async () => {
      assert.deepEqual(await rows("select tablename from pg_publication_tables where pubname = 'supabase_realtime'"), [{ tablename: "orders" }]);
      assert.deepEqual(await rows("select table_name from information_schema.views where table_schema = 'public'"), []);
    });

    await check("084 refuses to pass when something still exposes a secret; its rollback restores the old access", async () => {
      await client.query("begin");
      // A grant made through another role, which 084's revoke cannot remove.
      await client.query("create role other nologin; grant select (device_key) on print_devices to other; grant other to anon");
      await assert.rejects(client.query(src(`db/migrations/${GRANTS}`)), /084: anon can still read print_devices\.device_key/);
      await client.query("rollback");
      const rollback = src(`db/migrations/${GRANTS}`).match(/^--\s+(grant select on table restaurant_users,[\s\S]*?;)/m)![1]!.replace(/\n--/g, "\n");
      await client.query("begin");
      await client.query(rollback);
      assert.ok((await readable("authenticated")).includes("restaurant_users.password_current"));
      assert.ok((await readable("anon")).includes("print_jobs.document"));
      await client.query("rollback");
    });
    console.log(`  (${db.via})`);
  } finally {
    await db.stop();
  }
}

effectivePrivileges()
  .then(() => console.log(process.exitCode ? "\nSOME TESTS FAILED" : `\n${passed} assertions passed.`))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
