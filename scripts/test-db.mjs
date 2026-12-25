import { testPhotoPreviews } from "./test-photo-previews-db.mjs";
import pg from "pg";
import { testCatalogAdmin } from "./test-catalog-db.mjs";
import { testMapEngagement } from "./test-map-engagement-db.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { testCreatorMaps } from "./test-creator-db.mjs";
import { testProposalSearch } from "./test-proposal-search-db.mjs";
import { testMapTags } from "./test-map-tags-db.mjs";
import { testMapSearch } from "./test-map-search-db.mjs";
import { testCommentThread } from "./test-comment-thread-db.mjs";
import { testIntroductions } from "./test-introductions-db.mjs";
const url =
  process.env.TEST_DATABASE_URL ??
  `postgresql://${process.env.USER}@127.0.0.1:55432/cim_test`;
if (!new URL(url).pathname.endsWith("_test"))
  throw new Error("Use an isolated *_test database only.");
const c = new pg.Client({ connectionString: url });
await c.connect();
try {
  await c.query(`drop schema if exists supabase_migrations cascade; create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key,name text,statements text[]); drop schema if exists public cascade; drop schema if exists private cascade; drop schema if exists auth cascade; drop schema if exists storage cascade; create schema public; create schema auth; create schema storage;
do $$ begin if not exists(select 1 from pg_roles where rolname='anon') then create role anon nologin; end if; if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if; end $$;
grant usage on schema public,auth,storage to anon,authenticated,service_role;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text);
alter table storage.objects enable row level security;
create function storage.foldername(text) returns text[] language sql immutable as $$ select string_to_array($1,'/') $$;`);
  // Historical regression fixtures include member-created overseas places.
  // Install the new restriction after those fixtures, then verify the final policy.
  for (const f of (await fs.readdir("supabase/migrations")).sort()) {
    if (f.endsWith("_overseas_admin_registration.sql")) continue;
    await c.query(
      await fs.readFile(
        f.endsWith("_place_photos.sql")
          ? "docs/sql/add-place-photos.sql"
          : `supabase/migrations/${f}`,
        "utf8",
      ),
    );
  }
  await c.query(await fs.readFile("supabase/seed.sql", "utf8"));
  await testPhotoPreviews(c);
  // Verify migration privileges before any repair/SQL Editor scripts run.
  const frozen = await c.query(`select
    not has_function_privilege('service_role','public.record_anonymous_vote(uuid,text,smallint)','execute') as rpc_denied,
    not has_table_privilege('service_role','public.anonymous_map_place_votes','insert') as insert_denied,
    not has_table_privilege('service_role','public.anonymous_map_place_votes','update') as update_denied`);
  assert.ok(Object.values(frozen.rows[0]).every((value) => value === true));
  const searchEditorSql = await fs.readFile(
    "docs/sql/add-map-public-search.sql",
    "utf8",
  );
  await c.query(searchEditorSql);
  await c.query(searchEditorSql);
  const searchChecks = await c.query(
    await fs.readFile("docs/sql/check-map-public-search.sql", "utf8"),
  );
  assert.ok(
    Object.values(searchChecks[0].rows[0]).every((value) => value === true),
  );
  console.log(
    "PASS: map search SQL Editor script is repeatable and all three checks are true",
  );
  const repair = await fs.readFile(
    "docs/sql/repair-anonymous-votes-and-search-helpers.sql",
    "utf8",
  );
  await c.query(repair);
  await c.query(repair);
  const repairChecks = await c.query(
    await fs.readFile(
      "docs/sql/check-anonymous-votes-and-search-helpers.sql",
      "utf8",
    ),
  );
  assert.ok(
    Object.values(repairChecks[0].rows[0]).every((value) => value === true),
  );
  console.log(
    "PASS: anonymous-vote repair SQL repeats safely and checks inner/outer function permissions",
  );
  console.log("PASS: migrations and seed apply to PostgreSQL/PostGIS");
  const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    admin = "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    map = "11111111-1111-4111-8111-111111111111";
  await c.query("insert into auth.users(id) values($1),($2),($3)", [
    a,
    b,
    admin,
  ]);
  await c.query(
    "insert into private.user_roles(user_id,role) values($1,'contributor'),($2,'contributor'),($3,'admin')",
    [a, b, admin],
  );
  async function as(user, fn, role = "authenticated") {
    await c.query("begin");
    try {
      await c.query(`set local role ${role}`);
      await c.query("select set_config('request.jwt.claim.sub',$1,true)", [
        user ?? "",
      ]);
      const r = await fn();
      await c.query("commit");
      return r;
    } catch (e) {
      await c.query("rollback");
      throw e;
    }
  }
  async function command(user, payload) {
    return as(user, () =>
      c.query("select public.community_command($1::jsonb) result", [
        JSON.stringify(payload),
      ]),
    );
  }
  await assert.rejects(() =>
    as(a, () =>
      c.query("select public.reserve_search_operation($1,'gemini')", [a]),
    ),
  );
  for (let i = 0; i < 31; i++) {
    const result = await as(
      null,
      () =>
        c.query("select public.reserve_search_operation($1,'gemini') allowed", [
          a,
        ]),
      "service_role",
    );
    assert.equal(result.rows[0].allowed, i < 30);
  }
  await c.query(
    "update private.search_operation_limits set count=1000 where scope='global' and operation='gemini'",
  );
  assert.equal(
    (
      await as(
        null,
        () =>
          c.query(
            "select public.reserve_search_operation($1,'gemini') allowed",
            [b],
          ),
        "service_role",
      )
    ).rows[0].allowed,
    false,
  );
  console.log(
    "PASS: service-only search reservations enforce per-user and global caps",
  );
  const proposal = {
    mapId: map,
    name: "Test independent boutique",
    address: "Test",
    category: "빈티지",
    lat: 35.66,
    lng: 139.7,
    rationale: "직접 방문한 독립 편집숍으로 빈티지 선별이 주제에 적합합니다.",
    sourceNote: "테스트 전용 자체 생성 좌표와 이름. 외부 제공자 데이터 없음.",
  };
  const pid = (
    await as(a, () =>
      c.query("select public.submit_proposal($1::jsonb) id", [
        JSON.stringify(proposal),
      ]),
    )
  ).rows[0].id;
  const pendingRows = (
    await as(null, () => c.query("select * from public.map_places"), "anon")
  ).rows;
  assert.equal(pendingRows.length, 1);
  assert.equal(pendingRows[0].status, "pending");
  assert.equal(
    (
      await as(
        null,
        () =>
          c.query(
            "select public.map_places_in_bounds($1,139.6,35.6,139.8,35.8) items",
            [map],
          ),
        "anon",
      )
    ).rows[0].items.length,
    0,
  );
  assert.equal(
    (
      await as(
        null,
        () => c.query("select public.map_pending_places($1) items", [map]),
        "anon",
      )
    ).rows[0].items.length,
    1,
  );
  await command(b, { action: "vote", id: pid, value: 1 });
  assert.equal(
    (
      await c.query(
        "select count(*)::int n from public.map_place_votes where map_place_id=$1",
        [pid],
      )
    ).rows[0].n,
    1,
  );
  await command(b, { action: "vote", id: pid, value: 0 });
  const anonymousTokenHash = "d".repeat(64);
  // Historical fixtures are seeded as the database owner, not via the now-disabled RPC.
  await c.query(
    "insert into public.anonymous_map_place_votes(map_place_id,token_hash,value) values($1,$2,-1)",
    [pid, anonymousTokenHash],
  );
  for (const role of ["anon", "authenticated", "service_role"]) {
    for (const schema of ["public", "private"]) {
      await assert.rejects(
        () =>
          as(
            null,
            () =>
              c.query(
                `select ${schema}.record_anonymous_vote($1,$2,1::smallint)`,
                [pid, "e".repeat(64)],
              ),
            role,
          ),
        { code: "42501" },
      );
    }
    await assert.rejects(
      () =>
        as(
          null,
          () =>
            c.query(
              "insert into public.anonymous_map_place_votes(map_place_id,token_hash,value) values($1,$2,1)",
              [pid, "e".repeat(64)],
            ),
          role,
        ),
      { code: "42501" },
    );
    await assert.rejects(
      () =>
        as(
          null,
          () =>
            c.query(
              "update public.anonymous_map_place_votes set value=1 where map_place_id=$1",
              [pid],
            ),
          role,
        ),
      { code: "42501" },
    );
  }
  await assert.rejects(
    () =>
      c.query("select private.record_anonymous_vote($1,$2,1::smallint)", [
        pid,
        anonymousTokenHash,
      ]),
    { code: "42501" },
  );
  console.log(
    "PASS: legacy anonymous votes preserved; all new anonymous RPC/direct writes denied including service role",
  );
  assert.equal(
    (
      await c.query(
        "select value from public.anonymous_map_place_votes where map_place_id=$1 and token_hash=$2",
        [pid, anonymousTokenHash],
      )
    ).rows[0].value,
    -1,
  );
  await assert.rejects(() =>
    as(
      null,
      () =>
        c.query("select public.record_anonymous_vote($1,$2,$3::smallint)", [
          pid,
          "e".repeat(64),
          1,
        ]),
      "anon",
    ),
  );
  for (const schema of ["public", "private"]) {
    await assert.rejects(
      () =>
        as(
          null,
          () =>
            c.query(`select ${schema}.merge_anonymous_votes($1)`, [
              anonymousTokenHash,
            ]),
          "anon",
        ),
      { code: "42501" },
    );
  }
  await assert.rejects(
    () =>
      as(
        null,
        () => c.query("select * from public.anonymous_map_place_votes"),
        "authenticated",
      ),
    { code: "42501" },
  );
  // A newer account vote wins; merging removes its anonymous duplicate.
  await command(b, { action: "vote", id: pid, value: 1 });
  for (let repeat = 0; repeat < 2; repeat++) {
    await as(b, () =>
      c.query("select public.merge_anonymous_votes($1)", [anonymousTokenHash]),
    );
    assert.equal(
      (
        await c.query(
          "select count(*)::int n from public.anonymous_map_place_votes where token_hash=$1",
          [anonymousTokenHash],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await c.query(
          "select value from public.map_place_votes where map_place_id=$1 and user_id=$2",
          [pid, b],
        )
      ).rows[0].value,
      1,
    );
  }
  await command(b, { action: "vote", id: pid, value: 0 });
  await c.query(
    "insert into public.anonymous_map_place_votes(map_place_id,token_hash,value) values($1,$2,-1)",
    [pid, anonymousTokenHash],
  );
  await as(b, () =>
    c.query("select public.merge_anonymous_votes($1)", [anonymousTokenHash]),
  );
  assert.equal(
    (
      await c.query(
        "select value from public.map_place_votes where map_place_id=$1 and user_id=$2",
        [pid, b],
      )
    ).rows[0].value,
    -1,
  );
  assert.equal(
    (
      await c.query(
        "select count(*)::int n from public.anonymous_map_place_votes where token_hash=$1",
        [anonymousTokenHash],
      )
    ).rows[0].n,
    0,
  );
  await command(b, { action: "vote", id: pid, value: 0 });
  console.log(
    "PASS: authenticated anonymous-vote merge is repeatable and anon access stays blocked",
  );
  console.log(
    "PASS: pending proposals are readable and votable on the theme map, but hidden from the public bbox query",
  );
  await assert.rejects(
    as(b, () =>
      c.query("update public.map_places set status='approved' where id=$1", [
        pid,
      ]),
    ),
  );
  await assert.rejects(
    command(b, {
      action: "moderate",
      id: pid,
      status: "approved",
      reason: "unauthorized approval",
    }),
  );
  await command(admin, {
    action: "moderate",
    id: pid,
    status: "approved",
    reason: "출처와 주제 적합성 확인 완료",
  });
  assert.equal(
    (await as(null, () => c.query("select * from public.map_places"), "anon"))
      .rowCount,
    1,
  );
  await command(a, { action: "vote", id: pid, value: 1 });
  await command(a, { action: "vote", id: pid, value: -1 });
  assert.equal(
    (await c.query("select count(*)::int n from public.map_place_votes"))
      .rows[0].n,
    1,
  );
  await command(b, { action: "save", id: pid, enabled: true });
  assert.equal(
    (await as(a, () => c.query("select * from public.saves"))).rowCount,
    0,
  );
  assert.equal(
    (await as(b, () => c.query("select * from public.saves"))).rowCount,
    1,
  );
  await command(b, {
    action: "comment",
    id: pid,
    body: "직접 방문한 경험을 공유합니다.",
  });
  await command(b, { action: "follow", id: map, enabled: true });
  await command(b, {
    action: "report",
    id: pid,
    target: "map_place",
    reason: "위치 재확인 요청입니다.",
  });
  const bounds = (
    await as(
      null,
      () =>
        c.query(
          "select public.map_places_in_bounds($1,139.6,35.6,139.8,35.8) items",
          [map],
        ),
      "anon",
    )
  ).rows[0].items;
  assert.equal(bounds.length, 1);
  assert.equal(bounds[0].negative, 1);
  assert.equal(
    (
      await as(
        null,
        () =>
          c.query(
            "select public.map_places_in_bounds($1,139.8,35.6,139.9,35.8) items",
            [map],
          ),
        "anon",
      )
    ).rows[0].items.length,
    0,
  );
  console.log(
    "PASS: pending privacy, approval authorization, votes, private saves, comments, follows, reports, bbox",
  );
  const pidPlaceId = (
    await c.query("select place_id from public.map_places where id=$1", [pid])
  ).rows[0].place_id;
  const noRef = await as(
    null,
    () =>
      c.query(
        "select public.resolve_provider_place('google','ext-test-nonexistent') data",
      ),
    "service_role",
  );
  assert.equal(noRef.rows[0].data, null);
  await c.query(
    "insert into private.place_provider_refs(place_id,provider,external_id) values($1,'google','ext-test-1')",
    [pidPlaceId],
  );
  const ref = await as(
    null,
    () =>
      c.query(
        "select public.resolve_provider_place('google','ext-test-1') data",
      ),
    "service_role",
  );
  assert.equal(ref.rows[0].data.placeId, pidPlaceId);
  assert.equal(ref.rows[0].data.name, "Test independent boutique");
  assert.equal(typeof ref.rows[0].data.lat, "number");
  console.log(
    "PASS: resolve_provider_place returns canonical fields once linked, null otherwise",
  );
  const pid2 = (
    await as(a, () =>
      c.query("select public.submit_proposal($1::jsonb) id", [
        JSON.stringify({ ...proposal, name: "Duplicate test" }),
      ]),
    )
  ).rows[0].id;
  await command(admin, {
    action: "moderate",
    id: pid2,
    status: "approved",
    reason: "테스트 중복 승인 출처 확인",
  });
  await command(a, { action: "vote", id: pid2, value: 1 });
  const legacyMergeHash = "f".repeat(64);
  await c.query(
    "insert into public.anonymous_map_place_votes(map_place_id,token_hash,value) values($1,$2,1)",
    [pid2, legacyMergeHash],
  );
  assert.equal(
    (await c.query("select private.place_stats($1) result", [pid2])).rows[0]
      .result.positive,
    2,
  );
  await command(b, { action: "save", id: pid2, enabled: true });
  const place1 = (
    await c.query("select place_id from public.map_places where id=$1", [pid])
  ).rows[0].place_id;
  const place2 = (
    await c.query("select place_id from public.map_places where id=$1", [pid2])
  ).rows[0].place_id;
  await command(admin, {
    action: "merge",
    id: place2,
    targetId: place1,
    reason: "동일 현실 장소 중복 병합 테스트",
  });
  assert.equal(
    (
      await c.query(
        "select map_place_id from public.anonymous_map_place_votes where token_hash=$1",
        [legacyMergeHash],
      )
    ).rows[0].map_place_id,
    pid,
  );
  assert.equal(
    (await c.query("select private.place_stats($1) result", [pid])).rows[0]
      .result.positive,
    2,
  );
  assert.equal(
    (
      await c.query(
        "select count(*)::int n from public.map_place_votes where map_place_id=$1",
        [pid],
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (
      await c.query(
        "select count(*)::int n from public.saves where map_place_id=$1",
        [pid],
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (await c.query("select status from public.places where id=$1", [place2]))
      .rows[0].status,
    "merged",
  );
  await assert.rejects(
    command(admin, {
      action: "merge",
      id: place1,
      targetId: place1,
      reason: "잘못된 병합 롤백 테스트",
    }),
  );
  console.log(
    "PASS: transactional duplicate merge, one vote/save per user, invalid merge rollback",
  );
  await c.query(
    "update private.provider_settings set enabled=true,daily_limit=1 where provider='google'",
  );
  const session = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  await as(
    null,
    () =>
      c.query(
        "select public.reserve_provider('google','autocomplete',$1,$2,$3,3000)",
        [a, map, session],
      ),
    "service_role",
  );
  await assert.rejects(
    as(
      null,
      () =>
        c.query(
          "select public.reserve_provider('google','autocomplete',$1,$2,$3,3000)",
          [a, map, session],
        ),
      "service_role",
    ),
  );
  await assert.rejects(
    as(a, () =>
      c.query(
        "select public.reserve_provider('google','autocomplete',$1,$2,$3,3000)",
        [a, map, session],
      ),
    ),
  );
  console.log("PASS: provider budget hard limit and service-only API");
  await c.query(
    "update private.provider_settings set enabled=true,daily_limit=1 where provider='kakao'",
  );
  const attempts = await Promise.allSettled(
    [1, 2].map(async () => {
      const connection = new pg.Client({ connectionString: url });
      await connection.connect();
      try {
        await connection.query("set role service_role");
        return await connection.query(
          "select public.reserve_provider('kakao','keyword',$1,$2,$3,1000)",
          [a, map, session],
        );
      } finally {
        await connection.end();
      }
    }),
  );
  assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
  console.log("PASS: concurrent provider reservations cannot exceed hard cap");

  const member = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  await c.query("insert into auth.users(id) values($1)", [member]);
  const pending = (
    await as(member, () =>
      c.query("select public.submit_proposal($1::jsonb) id", [
        JSON.stringify({
          ...proposal,
          name: "Member shop",
          rationale: "빈티지 추천",
        }),
      ]),
    )
  ).rows[0].id;
  assert.equal(
    (
      await c.query("select status from public.map_places where id=$1", [
        pending,
      ])
    ).rows[0].status,
    "pending",
  );
  await assert.rejects(
    command(member, {
      action: "moderate",
      id: pending,
      status: "approved",
      reason: "unauthorized",
    }),
  );
  await assert.rejects(
    as(member, () =>
      c.query(
        "insert into public.theme_maps select * from public.theme_maps limit 1",
      ),
    ),
  );
  await command(member, { action: "verify_place", id: pid, kind: "visited" });
  await command(member, { action: "verify_place", id: pid, kind: "open" });
  const checks = (
    await as(
      null,
      () => c.query("select public.place_check_summary($1) data", [pid]),
      "anon",
    )
  ).rows[0].data;
  assert.equal(checks.visited, 0);
  assert.equal(checks.open, 1);
  assert.ok(checks.last_open_checked_at);
  await assert.rejects(
    command(member, { action: "verify_place", id: pending, kind: "visited" }),
  );
  await c.query(
    "update private.provider_settings set enabled=true,daily_limit=100,monthly_limit=1000 where provider='google'",
  );
  await as(
    member,
    () =>
      c.query(
        "select public.reserve_provider('google','autocomplete',$1,$2,$3,2830)",
        [member, map, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"],
      ),
    "service_role",
  );
  console.log(
    "PASS: member proposal stays pending; approval/map creation denied; verification upsert and member search allowed",
  );

  const adminPid = (
    await as(admin, () =>
      c.query("select public.submit_proposal($1::jsonb) id", [
        JSON.stringify({
          ...proposal,
          name: "Admin curated shop",
          lat: 35.661,
          lng: 139.701,
        }),
      ]),
    )
  ).rows[0].id;
  assert.equal(
    (
      await c.query("select status from public.map_places where id=$1", [
        adminPid,
      ])
    ).rows[0].status,
    "approved",
  );
  assert.equal(
    (
      await as(
        null,
        () =>
          c.query(
            "select public.map_places_in_bounds($1,139.6,35.6,139.8,35.8) items",
            [map],
          ),
        "anon",
      )
    ).rows[0].items.some((item) => item.id === adminPid),
    true,
  );
  console.log("PASS: admin proposals publish immediately, no approval step");

  // Vertical slice inventory is synthetic test data, never production POIs.
  const beforeCount = Number(
    (await c.query("select count(*) from public.places")).rows[0].count,
  );
  await c.query(`insert into public.our_search_places(source,source_id,primary_name,country_code,locality,address,latitude,longitude,category,search_text,release) values
    ('overture','test-poi-1','Synthetic Overture Shop','JP','Tokyo','Test address',35.665,139.705,'vintage','Synthetic Overture Shop 別名','test'),
    ('overture','test-poi-outside','Synthetic Overture Shop','FR','Paris','Test address',48.85,2.35,'vintage','Synthetic Overture Shop','test')`);
  assert.equal(
    Number((await c.query("select count(*) from public.places")).rows[0].count),
    beforeCount,
  );
  await assert.rejects(() =>
    as(a, () => c.query("select * from public.our_search_places")),
  );
  await assert.rejects(() =>
    as(a, () =>
      c.query("select public.search_overture_places('Synthetic',$1)", [map]),
    ),
  );
  const hits = (
    await as(
      null,
      () =>
        c.query("select public.search_overture_places('別名',$1) items", [map]),
      "service_role",
    )
  ).rows[0].items;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].externalId, "test-poi-1");
  const outside = (
    await as(
      null,
      () =>
        c.query(
          "select public.overture_place_details('test-poi-outside',$1) item",
          [map],
        ),
      "service_role",
    )
  ).rows[0].item;
  assert.equal(outside, null);
  const map2 = "22222222-2222-4222-8222-222222222229";
  await c.query(
    `insert into public.theme_maps(id,slug,title,description,rules,country,city,bounds,status) select $1,'test-second-theme','Second theme',description,rules,country,city,bounds,status from public.theme_maps where id=$2`,
    [map2, map],
  );
  const actor1 = "abcdef01-dddd-4ddd-8ddd-dddddddddddd",
    actor2 = "abcdef02-eeee-4eee-8eee-eeeeeeeeeeee";
  await c.query("insert into auth.users(id) values($1),($2)", [actor1, actor2]);
  const selected = {
    ...proposal,
    name: "Synthetic Overture Shop",
    address: "Test address",
    lat: 35.665,
    lng: 139.705,
  };
  async function resolved(connection, user, mapId) {
    return connection.query(
      "select public.submit_resolved_proposal($1,$2,'overture','test-poi-1',true) id",
      [JSON.stringify({ ...selected, mapId }), user],
    );
  }
  // Two separate database sessions submit the same provider ID simultaneously.
  const concurrent = new pg.Client({ connectionString: url });
  await concurrent.connect();
  let first, second;
  try {
    [first, second] = await Promise.all([
      resolved(c, actor1, map),
      resolved(concurrent, actor2, map2),
    ]);
  } finally {
    await concurrent.end();
  }
  const links = (
    await c.query(
      "select place_id from public.map_places where id=any($1::uuid[])",
      [[first.rows[0].id, second.rows[0].id]],
    )
  ).rows;
  assert.equal(links.length, 2);
  assert.equal(links[0].place_id, links[1].place_id);
  assert.equal(
    Number((await c.query("select count(*) from public.places")).rows[0].count),
    beforeCount + 1,
  );
  assert.equal((await resolved(c, actor1, map)).rows[0].id, first.rows[0].id);
  assert.equal(
    (
      await c.query("select source_type from public.places where id=$1", [
        links[0].place_id,
      ])
    ).rows[0].source_type,
    "overture",
  );
  const internalHits = (
    await as(actor2, () =>
      c.query("select public.search_internal_places('Synthetic',$1) items", [
        map,
      ]),
    )
  ).rows[0].items;
  assert.equal(internalHits[0].id, links[0].place_id);
  const pins = (
    await as(
      null,
      () => c.query("select public.map_pending_places($1) items", [map]),
      "anon",
    )
  ).rows[0].items;
  assert(pins.some((p) => p.id === first.rows[0].id && p.lat === 35.665));
  await assert.rejects(() =>
    as(actor1, () =>
      c.query(
        "select public.submit_resolved_proposal($1,$2,'overture','fake',true)",
        [JSON.stringify(selected), actor1],
      ),
    ),
  );
  // Conservative resolution reuses an exact nearby independently added place.
  const manual = (
    await as(actor2, () =>
      c.query("select public.submit_proposal($1) id", [
        JSON.stringify({ ...selected, mapId: map2 }),
      ]),
    )
  ).rows[0].id;
  assert.equal(manual, second.rows[0].id);
  const separate = (
    await as(actor2, () =>
      c.query("select public.submit_proposal($1) id", [
        JSON.stringify({
          ...selected,
          name: "Synthetic Overture Shop Annex",
          mapId: map2,
        }),
      ]),
    )
  ).rows[0].id;
  assert.notEqual(separate, manual);
  console.log(
    "PASS: search inventory isolation, scoped alias search, concurrent promotion, same/cross-map reuse, pending pins, conservative resolution and RPC permissions",
  );

  const etlDir = await fs.mkdtemp(path.join(tmpdir(), "cim-etl-test-"));
  try {
    const fixture = path.join(etlDir, "extract.ndjson");
    const row = {
      id: "etl-fixture",
      names: { primary: "ETL Fixture", common: { ja: "テスト" } },
      addresses: [{ country: "JP", locality: "Tokyo" }],
      categories: { primary: "vintage" },
      longitude: 139.71,
      latitude: 35.67,
    };
    await fs.writeFile(fixture, JSON.stringify(row) + "\n");
    const run = () =>
      promisify(execFile)(
        process.execPath,
        ["scripts/overture/ingest.mjs", "tokyo", "2026-08-19.0", fixture],
        { env: { ...process.env, OVERTURE_DATABASE_URL: url } },
      );
    const placeCount = Number(
      (await c.query("select count(*) from public.places")).rows[0].count,
    );
    await run();
    await run();
    assert.equal(
      Number(
        (
          await c.query(
            "select count(*) from public.our_search_places where source_id='etl-fixture'",
          )
        ).rows[0].count,
      ),
      1,
    );
    assert.equal(
      Number(
        (await c.query("select count(*) from public.places")).rows[0].count,
      ),
      placeCount,
    );
    await fs.writeFile(fixture, "");
    await assert.rejects(run);
    assert.equal(
      Number(
        (
          await c.query(
            "select count(*) from public.our_search_places where source_id='etl-fixture'",
          )
        ).rows[0].count,
      ),
      1,
    );
    console.log(
      "PASS: regional ETL normalization, idempotent refresh, no Place promotion and empty-extract rollback",
    );
  } finally {
    await fs.rm(etlDir, { recursive: true, force: true });
  }

  // Photos use canonical places, private storage and service-only publication.
  const photoPlace = (
    await c.query(
      "select place_id from public.map_places where status='approved' limit 1",
    )
  ).rows[0].place_id;
  const photoId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const photoLease = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  async function reservePhoto(user, id = photoId, lease = photoLease) {
    return as(user, () =>
      c.query(
        "select public.reserve_place_photo($1,$2,'Test photo',$3) result",
        [id, photoPlace, lease],
      ),
    );
  }
  await reservePhoto(a);
  assert.equal(
    (
      await as(
        null,
        () =>
          c.query("select * from public.place_photos where id=$1", [photoId]),
        "anon",
      )
    ).rowCount,
    0,
  );
  await assert.rejects(() => reservePhoto(b));
  await assert.rejects(() => reservePhoto(a));
  await assert.rejects(() =>
    as(a, () =>
      c.query("select public.finish_place_photo($1,$2,100,100)", [
        photoId,
        photoLease,
      ]),
    ),
  );
  await as(
    null,
    () =>
      c.query("select public.finish_place_photo($1,$2,100,100)", [
        photoId,
        photoLease,
      ]),
    "service_role",
  );
  assert.equal((await reservePhoto(a)).rows[0].result.status, "visible");
  assert.equal(
    (
      await as(
        null,
        () =>
          c.query("select * from public.place_photos where id=$1", [photoId]),
        "anon",
      )
    ).rowCount,
    1,
  );
  await assert.rejects(() =>
    command(b, { action: "delete_photo", id: photoId }),
  );
  await assert.rejects(() =>
    command(b, {
      action: "hide_photo",
      id: photoId,
      reason: "Photo is unrelated",
    }),
  );
  await command(b, {
    action: "report",
    target: "photo",
    id: photoId,
    reason: "Photo is unrelated",
  });
  const snapshot = (
    await as(admin, () => c.query("select public.admin_snapshot() result"))
  ).rows[0].result;
  assert.ok(snapshot.reports.some((r) => r.photo_id === photoId));
  await command(admin, {
    action: "hide_photo",
    id: photoId,
    reason: "Photo is unrelated",
  });
  assert.equal(
    (
      await as(
        null,
        () =>
          c.query("select * from public.place_photos where id=$1", [photoId]),
        "anon",
      )
    ).rowCount,
    0,
  );
  await command(a, { action: "delete_photo", id: photoId });
  assert.equal(
    (
      await c.query(
        "select cardinality(cleanup_paths) n from public.place_photos where id=$1",
        [photoId],
      )
    ).rows[0].n,
    2,
  );
  await c.query(
    "update private.user_roles set suspended=true where user_id=$1",
    [b],
  );
  await assert.rejects(() =>
    reservePhoto(b, "ffffffff-ffff-4fff-8fff-ffffffffffff"),
  );
  await c.query(
    "update private.user_roles set suspended=false where user_id=$1",
    [b],
  );
  await c.query(
    "insert into private.write_limits(user_id,bucket,period,count) values($1,'photo',date_trunc('hour',now()),20) on conflict(user_id,bucket,period) do update set count=20",
    [b],
  );
  await assert.rejects(() =>
    reservePhoto(b, "ffffffff-ffff-4fff-8fff-ffffffffffff"),
  );
  console.log(
    "PASS: photo ownership, public RLS, retry locking, service-only publication, reports, moderation, cleanup, suspended accounts and hourly caps",
  );

  const mergeDestination = (
    await c.query(
      "insert into public.places(name,address,category,location,country,city,status) select 'Photo merge destination',address,category,location,country,city,'active' from public.places where id=$1 returning id",
      [photoPlace],
    )
  ).rows[0].id;
  await assert.rejects(() =>
    as(a, () =>
      c.query(
        "select public.reserve_place_photo(gen_random_uuid(),$1,'Invisible',gen_random_uuid())",
        [mergeDestination],
      ),
    ),
  );
  const sourceMap = (
    await c.query(
      "select map_id from public.map_places where place_id=$1 and status='approved' limit 1",
      [photoPlace],
    )
  ).rows[0].map_id;
  await c.query(
    "insert into public.map_places(map_id,place_id,added_by,rationale,status) values($1,$2,$3,'Photo merge verification','approved')",
    [sourceMap, mergeDestination, admin],
  );
  await command(admin, {
    action: "merge",
    id: photoPlace,
    targetId: mergeDestination,
    reason: "Merge photo test fixtures",
  });
  assert.equal(
    (
      await c.query("select place_id from public.place_photos where id=$1", [
        photoId,
      ])
    ).rows[0].place_id,
    mergeDestination,
  );
  const stalePhoto = "99999999-9999-4999-8999-999999999999";
  await c.query(
    "insert into public.place_photos(id,place_id,author_id,file_path,thumbnail_path,updated_at) values($1,$2,$3,'stale.webp','stale-thumb.webp',now()-interval '2 hours')",
    [stalePhoto, mergeDestination, a],
  );
  await as(
    null,
    () => c.query("select public.expire_photo_uploads()"),
    "service_role",
  );
  assert.equal(
    (
      await c.query("select status from public.place_photos where id=$1", [
        stalePhoto,
      ])
    ).rows[0].status,
    "deleted",
  );
  await as(
    null,
    () =>
      c.query("select public.ack_photo_cleanup($1,array['stale.webp'])", [
        stalePhoto,
      ]),
    "service_role",
  );
  assert.deepEqual(
    (
      await c.query(
        "select cleanup_paths from public.place_photos where id=$1",
        [stalePhoto],
      )
    ).rows[0].cleanup_paths,
    ["stale-thumb.webp"],
  );
  console.log(
    "PASS: invisible-place upload denial, canonical place merge and abandoned-upload expiry/cleanup acknowledgement",
  );

  // Canonical station query: PostGIS radius, public visibility and service-only writes.
  await c.query("begin");
  try {
    const placeId = "22222222-2222-4222-8222-222222222223";
    const mapPlaceId = "22222222-2222-4222-8222-222222222224";
    await c.query(
      "insert into public.places(id,name,address,category,location,country,city,status) values($1,'Station test','Tokyo','test',extensions.st_setsrid(extensions.st_makepoint(139.7,35.66),4326),'JP','Tokyo','active')",
      [placeId],
    );
    await c.query(
      "insert into public.map_places(id,map_id,place_id,added_by,rationale,status) values($1,$2,$3,$4,'Station test','approved')",
      [mapPlaceId, map, placeId, a],
    );
    assert.equal(
      (
        await c.query("select public.nearby_rail_stations($1) result", [
          placeId,
        ])
      ).rows[0].result.status,
      "preparing",
    );
    const stations = [0, 1, 2, 3, 4].map((i) => ({
      id: `test:station:${i}`,
      name: `Station ${i}`,
      local_name: `Station ${i}`,
      kind: i % 2 ? "train" : "subway",
      lat: 35.66 + i * 0.001,
      lng: 139.7,
    }));
    stations.push({
      id: "test:distant",
      name: "Distant",
      local_name: "Distant",
      kind: "train",
      lat: 35.69,
      lng: 139.7,
    });
    await c.query(
      "select public.replace_rail_station_region('tokyo',$1::jsonb)",
      [JSON.stringify(stations)],
    );
    const beforeRevision = (
      await c.query(
        "select revision from public.rail_station_regions where id='tokyo'",
      )
    ).rows[0].revision;
    await c.query("savepoint bad_snapshot");
    await assert.rejects(() =>
      c.query("select public.replace_rail_station_region('tokyo',$1::jsonb)", [
        JSON.stringify([{ ...stations[0], kind: "bus" }]),
      ]),
    );
    await c.query("rollback to savepoint bad_snapshot");
    assert.equal(
      (
        await c.query(
          "select revision from public.rail_station_regions where id='tokyo'",
        )
      ).rows[0].revision,
      beforeRevision,
    );
    await c.query("set local role anon");
    const result = (
      await c.query("select public.nearby_rail_stations($1) result", [placeId])
    ).rows[0].result;
    assert.equal(result.status, "ready");
    assert.equal(result.stations.length, 3);
    assert.equal(result.stations[0].distance_m, 0);
    assert.ok(
      result.stations[1].distance_m > 100 &&
        result.stations[1].distance_m < 120,
    );
    assert.ok(result.stations[2].distance_m > result.stations[1].distance_m);
    await c.query("reset role");
    for (const role of ["anon", "authenticated"]) {
      await c.query("savepoint write_denied");
      await c.query(`set local role ${role}`);
      await assert.rejects(() =>
        c.query(
          "select public.replace_rail_station_region('tokyo',$1::jsonb)",
          [JSON.stringify(stations)],
        ),
      );
      await c.query("rollback to savepoint write_denied");
      await c.query("savepoint write_denied");
      await c.query(`set local role ${role}`);
      await assert.rejects(() => c.query("delete from public.rail_stations"));
      await c.query("rollback to savepoint write_denied");
    }
    await c.query(
      "update public.map_places set status='archived' where id=$1",
      [mapPlaceId],
    );
    await c.query("set local role anon");
    assert.equal(
      (
        await c.query("select public.nearby_rail_stations($1) result", [
          placeId,
        ])
      ).rows[0].result,
      null,
    );
    await c.query("reset role");
    console.log(
      "PASS: station radius/limit/order, public visibility, RLS and atomic invalid snapshot rollback",
    );
  } finally {
    await c.query("rollback");
  }

  await testMapSearch(c);
  const proposalSetupSql = await fs.readFile(
    "docs/sql/setup-proposal-search.sql",
    "utf8",
  );
  // Reproduce production without the shared normalization prerequisite. Rename
  // within a transaction so existing expression-index dependencies stay intact.
  await c.query("begin");
  try {
    await c.query(
      "alter function public.search_normalize(text) rename to proposal_test_existing_normalize",
    );
    const standaloneSetup = proposalSetupSql
      .replace(/^begin;\s*$/m, "")
      .replace(/^commit;\s*$/m, "");
    await c.query(standaloneSetup);
    await c.query(standaloneSetup);
    const normalized = (
      await c.query(
        "select public.search_normalize(' ＶＩＮＴＡＧＥ　 Shop ') value",
      )
    ).rows[0].value;
    assert.equal(normalized, "vintage shop");
    console.log(
      "PASS: proposal setup works independently without search_normalize and is repeatable",
    );
  } finally {
    await c.query("rollback");
  }
  await c.query(proposalSetupSql);
  await c.query(proposalSetupSql);
  const proposalActivateSql = await fs.readFile(
    "docs/sql/activate-proposal-search.sql",
    "utf8",
  );
  // Reproduce the failed remote setup: an empty derivative table and a
  // disabled trigger. Cleanup must remove only these retired objects.
  await c.query(`create table public.proposal_search_names(source text,source_id text);
    create function private.proposal_name_terms(text,text[],text) returns text language sql as $$ select 'test'::text $$;
    create function private.sync_proposal_search_names() returns trigger language plpgsql as $$ begin return new; end $$;
    create function public.backfill_proposal_search_names(integer) returns jsonb language sql as $$ select '{}'::jsonb $$;
    create trigger sync_proposal_search_names after insert on public.our_search_places for each row execute function private.sync_proposal_search_names();
    alter table public.our_search_places disable trigger sync_proposal_search_names;`);
  await c.query(proposalActivateSql);
  await c.query(proposalActivateSql);
  assert.equal(
    (await c.query("select to_regclass('public.proposal_search_names') names"))
      .rows[0].names,
    null,
  );
  assert.equal(
    (
      await c.query(
        "select count(*)::int n from pg_trigger where tgname='sync_proposal_search_names'",
      )
    ).rows[0].n,
    0,
  );
  console.log("PASS: failed legacy setup cleanup is explicit and repeatable");
  const combinedProposalSql = await fs.readFile(
    "docs/sql/apply-lightweight-proposal-search.sql",
    "utf8",
  );
  await c.query(combinedProposalSql);
  await c.query(combinedProposalSql);
  // RESTRICT must roll back replacement functions when an unexpected view
  // still depends on the retired table. Never cascade into another feature.
  await c.query("begin");
  await c.query(
    "create table public.proposal_search_names(source text); create view public.proposal_cleanup_dependency as select source from public.proposal_search_names",
  );
  await c.query("savepoint dependency_guard");
  await assert.rejects(
    c.query(
      proposalActivateSql
        .replace(/^begin;\s*$/m, "")
        .replace(/^commit;\s*$/m, ""),
    ),
    (error) => error.code === "2BP01",
  );
  await c.query("rollback to savepoint dependency_guard");
  assert.ok(
    (await c.query("select to_regclass('public.proposal_search_names') names"))
      .rows[0].names,
  );
  await c.query("rollback");
  console.log(
    "PASS: unknown cleanup dependencies are preserved by transaction rollback",
  );
  const proposalChecks = await c.query(
    await fs.readFile("docs/sql/check-proposal-search.sql", "utf8"),
  );
  assert.ok(
    Object.values(
      (Array.isArray(proposalChecks) ? proposalChecks[0] : proposalChecks)
        .rows[0],
    ).every((value) => value === true),
  );
  console.log(
    "PASS: proposal search SQL Editor script repeats safely and all three checks are true",
  );
  await testProposalSearch(c);
  await testMapEngagement(c);
  await testCreatorMaps(c);
  await testIntroductions(c);
  await testCommentThread(c);
  await testMapTags(c);
  await testCatalogAdmin(c);
  const functions = (
    await c.query(
      "select n.nspname,p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prosecdef",
    )
  ).rows;
  assert.equal(functions.length, 0);
  console.log("PASS: no public SECURITY DEFINER functions");
  await c.query(
    await fs.readFile(
      "supabase/migrations/20261117113757_overseas_admin_registration.sql",
      "utf8",
    ),
  );
  const registration = await promisify(execFile)(
    process.execPath,
    ["scripts/test-place-registration-db.mjs"],
    { env: { ...process.env, TEST_DATABASE_URL: url } },
  );
  process.stdout.write(registration.stdout);
} finally {
  await c.end();
}
