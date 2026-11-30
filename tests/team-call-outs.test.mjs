import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import { parseAthensDateTime } from "../src/lib/call-outs.ts";

const reactUrl = import.meta.resolve("react");
const modules = {
    "@/lib/auth-guard": `
        export async function getCurrentSession() { return globalThis.__teamCallOutTest.session; }
        export async function requireAdmin() {
            const session = await getCurrentSession();
            if (!session) throw new Error('redirect:/sign-in');
            if (session.user.role !== 'ADMIN') throw new Error('redirect:/');
            return session;
        }`,
    "@/lib/prisma": `export const prisma = globalThis.__teamCallOutTest.prisma;`,
    "next/link": `import React from '${reactUrl}'; export default function Link(props) { return React.createElement('a', props); }`,
    "@/components/ui/button": `import React from '${reactUrl}'; export function Button({ children, type, render }) { return render ? React.cloneElement(render, {}, children) : React.createElement('button', { type }, children); }`,
    "@/components/ui/export-menu": `import React from '${reactUrl}'; export function ExportMenu({ items }) { return items.map(item => React.createElement('a', { key: item.href, href: item.href }, item.label)); }`,
};
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier in modules)
            return {
                url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`,
                shortCircuit: true,
            };
        if (specifier.startsWith("@/")) {
            const base = new URL(
                `../src/${specifier.slice(2)}`,
                import.meta.url,
            );
            return nextResolve(
                `${base.href}${existsSync(new URL(`${base.href}.ts`)) ? ".ts" : ".tsx"}`,
                context,
            );
        }
        return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
        if (url.endsWith(".tsx"))
            return {
                format: "module",
                shortCircuit: true,
                source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
                    compilerOptions: {
                        jsx: ts.JsxEmit.ReactJSX,
                        module: ts.ModuleKind.ESNext,
                    },
                }).outputText,
            };
        return nextLoad(url, context);
    },
});

const users = [
    { id: "admin", name: "Admin", email: "admin@example.test", isActive: true },
    {
        id: "engineer",
        name: "Alex",
        email: "alex@example.test",
        isActive: true,
    },
    {
        id: "inactive",
        name: "Alex",
        email: "former@example.test",
        isActive: false,
    },
];
function entry(id, userId, start, end, reason, role = "SUPPORT") {
    return {
        id,
        userId,
        user: users.find((user) => user.id === userId),
        startedAt: parseAthensDateTime(start),
        endedAt: parseAthensDateTime(end),
        role,
        dutyDate: role === "SUPPORT" ? null : start.slice(0, 10),
        reason,
    };
}
const entries = [
    entry(
        "overnight",
        "engineer",
        "2026-10-31T23:30",
        "2026-11-01T00:30",
        "Cross-month incident",
        "PRIMARY",
    ),
    entry(
        "november",
        "engineer",
        "2026-11-01T00:30",
        "2026-11-01T01:31",
        "November support",
    ),
    entry(
        "inactive",
        "inactive",
        "2026-10-20T10:00",
        "2026-10-20T10:15",
        "Historical support",
    ),
    entry(
        "admin",
        "admin",
        "2026-10-21T10:00",
        "2026-10-21T10:15",
        "Admin support",
    ),
];
const state = (globalThis.__teamCallOutTest = {
    session: null,
    callOutQueries: [],
    userQueries: 0,
    prisma: {
        user: {
            async findMany() {
                state.userQueries++;
                return users;
            },
        },
        callOut: {
            async findMany(query) {
                state.callOutQueries.push(query);
                return entries
                    .filter(
                        (entry) =>
                            !query.where.userId ||
                            entry.userId === query.where.userId,
                    )
                    .toSorted((a, b) =>
                        query.orderBy[0].startedAt === "asc"
                            ? a.startedAt - b.startedAt
                            : b.startedAt - a.startedAt,
                    );
            },
        },
    },
});
const { GET } = await import("../src/app/api/admin/call-outs/export/route.ts");
const { default: Page } =
    await import("../src/app/(app)/admin/call-outs/page.tsx");
const { parseTeamCallOutFilters, teamCallOutExportUrl } =
    await import("../src/lib/team-call-outs.ts");
const request = (query) =>
    new Request(
        `https://example.test/api/admin/call-outs/export${query ?? ""}`,
    );
const dailyHeader =
    '"work_date","hours_to_log","minutes_worked","duty_role","start_athens","end_athens","reason"';
function reset(role = "ADMIN") {
    state.session = role ? { user: { id: "admin", role } } : null;
    state.callOutQueries = [];
    state.userQueries = 0;
}
async function pageContent(params = {}) {
    const suspense = Page({ searchParams: Promise.resolve(params) });
    return suspense.props.children.type(suspense.props.children.props);
}
async function renderPage(params) {
    return renderToStaticMarkup(await pageContent(params));
}

test("team page and export deny anonymous and engineer access before reading any team data", async () => {
    for (const role of [null, "ENGINEER"]) {
        reset(role);
        for (const format of ["csv", "daily"])
            assert.equal(
                (await GET(request(`?userId=inactive&format=${format}`)))
                    .status,
                role ? 403 : 401,
            );
        await assert.rejects(pageContent(), /redirect:/);
        assert.equal(state.callOutQueries.length, 0);
        assert.equal(state.userQueries, 0);
    }
});

test("admins export all members, including inactive members, with member identity per daily row", async () => {
    reset();
    const response = await GET(request());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const csv = await response.text();
    assert.match(csv, /^"member_name","member_email","work_date"/);
    assert.match(csv, /Admin support/);
    assert.match(csv, /"Alex","former@example.test"/);
    assert.match(csv, /Historical support/);
    assert.equal(csv.split("\r\n").length, 5);
});

test("member and month filters retain cross-month daily portions and exclude other members", async () => {
    reset();
    const response = await GET(request("?userId=engineer&month=2026-10"));
    const csv = await response.text();
    assert.match(
        response.headers.get("Content-Disposition"),
        /team-call-outs-member-2026-10.csv/,
    );
    assert.equal(csv.split("\r\n").length, 2);
    assert.match(csv, /"2026-10-31","1","60"/);
    assert.doesNotMatch(csv, /\r?\n[^\r\n]*"2026-11-01","1","30"/);
    assert.doesNotMatch(
        csv,
        /Historical support|Admin support|November support/,
    );
    assert.equal(state.callOutQueries[0].where.userId, "engineer");
    const november = await (
        await GET(request("?userId=engineer&month=2026-11"))
    ).text();
    assert.match(november, /"2026-11-01","2","61","","SUPPORT"/);
    assert.doesNotMatch(november, /Cross-month incident/);
    const inactive = await (await GET(request("?userId=inactive"))).text();
    assert.match(inactive, /Historical support/);
    assert.doesNotMatch(
        inactive,
        /Admin support|Cross-month incident|November support/,
    );
});

test("combined team export groups complete personal exports under member names, keeping namesakes separate", async () => {
    reset();
    entries.push(
        entry(
            "overtime",
            "engineer",
            "2026-11-02T18:00",
            "2026-11-02T19:15",
            "Project overtime",
            "OVERTIME",
        ),
    );
    try {
        const response = await GET(request("?format=daily"));
        assert.equal(response.status, 200);
        assert.equal(
            response.headers.get("Content-Type"),
            "text/csv; charset=utf-8",
        );
        assert.equal(
            response.headers.get("Cache-Control"),
            "private, no-store",
        );
        assert.match(
            response.headers.get("Content-Disposition"),
            /filename="team-call-outs-daily-hours.csv"/,
        );
        const csv = await response.text();
        assert.doesNotMatch(csv, /member_name|member_email|@example.test/);
        assert.deepEqual(csv.split("\r\n"), [
            '"Admin"',
            dailyHeader,
            '"2026-10-21","1","15","SUPPORT","2026-10-21T10:00","2026-10-21T10:15","Admin support"',
            '""',
            '""',
            '"Normal call-outs"',
            '"21/10/26 | 10:00 - 10:15 | Admin support"',
            '""',
            '"Overtime"',
            '"No entries."',
            '""',
            '"Alex"',
            dailyHeader,
            '"2026-10-31","1","30","PRIMARY","2026-10-31T23:30","2026-11-01T00:30","Cross-month incident"',
            '"2026-11-01","0","30","PRIMARY","2026-10-31T23:30","2026-11-01T00:30","Cross-month incident"',
            '"2026-11-01","2","61","SUPPORT","2026-11-01T00:30","2026-11-01T01:31","November support"',
            '"2026-11-02","2","75","OVERTIME","2026-11-02T18:00","2026-11-02T19:15","Project overtime"',
            '""',
            '""',
            '"Normal call-outs"',
            '"31/10/26 | 23:30 - 00:30 | Cross-month incident"',
            '"01/11/26 | 00:30 - 01:31 | November support"',
            '""',
            '"Overtime"',
            '"02/11/26 | 18:00 - 19:15 | Project overtime"',
            '""',
            '"Alex"',
            dailyHeader,
            '"2026-10-20","1","15","SUPPORT","2026-10-20T10:00","2026-10-20T10:15","Historical support"',
            '""',
            '""',
            '"Normal call-outs"',
            '"20/10/26 | 10:00 - 10:15 | Historical support"',
            '""',
            '"Overtime"',
            '"No entries."',
        ]);
    } finally {
        entries.pop();
    }
});

test("combined monthly team export allocates before work-month filtering and formats only start-month entries", async () => {
    reset();
    const october = await GET(
        request("?userId=engineer&month=2026-10&format=daily"),
    );
    assert.match(
        october.headers.get("Content-Disposition"),
        /filename="team-call-outs-member-2026-10-daily-hours.csv"/,
    );
    assert.deepEqual((await october.text()).split("\r\n"), [
        '"Alex"',
        dailyHeader,
        '"2026-10-31","1","30","PRIMARY","2026-10-31T23:30","2026-11-01T00:30","Cross-month incident"',
        '""',
        '""',
        '"Normal call-outs"',
        '"31/10/26 | 23:30 - 00:30 | Cross-month incident"',
        '""',
        '"Overtime"',
        '"No entries."',
    ]);
    const november = await (
        await GET(request("?userId=engineer&month=2026-11&format=daily"))
    ).text();
    assert.match(november, /"2026-11-01","0","30","PRIMARY"/);
    assert.match(november, /"2026-11-01","2","61","SUPPORT"/);
    assert.match(november, /01\/11\/26 \| 00:30 - 01:31 \| November support/);
    assert.doesNotMatch(
        november,
        /\| Cross-month incident|Historical support|Admin support/,
    );
    assert.equal(state.callOutQueries[0].where.userId, "engineer");
    const allNovember = await (
        await GET(request("?month=2026-11&format=daily"))
    ).text();
    assert.equal(allNovember, november);

    const inactive = await (
        await GET(request("?userId=inactive&format=daily"))
    ).text();
    assert.match(inactive, /^"Alex"\r\n"work_date"/);
    assert.match(inactive, /20\/10\/26 \| 10:00 - 10:15 \| Historical support/);
    assert.doesNotMatch(
        inactive,
        /alex@example.test|Admin support|Cross-month incident/,
    );

    const empty = await (
        await GET(request("?month=2025-01&format=daily"))
    ).text();
    assert.equal(empty.split("\r\n")[0], dailyHeader);
    assert.deepEqual(empty.split("\r\n").slice(1), [
        '""',
        '""',
        '"Normal call-outs"',
        '"No entries."',
        '""',
        '"Overtime"',
        '"No entries."',
    ]);
});

test("monthly name sections exclude members whose work ends at the month boundary", async () => {
    reset();
    entries.push(
        entry(
            "midnight",
            "inactive",
            "2026-11-30T23:30",
            "2026-12-01T00:00",
            "Ends at midnight",
        ),
    );
    try {
        const november = await (
            await GET(request("?userId=inactive&month=2026-11&format=daily"))
        ).text();
        assert.match(november, /^"Alex"\r\n"work_date"/);
        assert.match(november, /"2026-11-30","1","30"/);
        const december = await (
            await GET(request("?month=2026-12&format=daily"))
        ).text();
        assert.equal(december.split("\r\n")[0], dailyHeader);
        assert.doesNotMatch(december, /"Alex"|"Admin"|Ends at midnight/);
    } finally {
        entries.pop();
    }
});

test("invalid and repeated export filters fail before reading logs; empty results retain CSV headers", async () => {
    reset();
    for (const query of [
        "?month=2026-13",
        "?month=0000-01",
        "?month=2026-1",
        "?month=garbage",
        "?month=2026-10&month=2026-11",
        "?userId=admin&userId=inactive",
        "?format=unknown",
        "?format=",
        "?format=daily&format=csv",
        "?format=daily&format=daily",
        "?format=daily&month=2026-13",
        "?format=daily&userId=admin&userId=inactive",
    ])
        assert.equal((await GET(request(query))).status, 400);
    assert.equal(state.callOutQueries.length, 0);
    const empty = await (await GET(request("?month=2025-01"))).text();
    assert.equal(empty.split("\r\n").length, 1);
    const cleared = await GET(request("?userId=&month="));
    assert.equal(cleared.status, 200);
});

test("admin page renders distinct member identities, hours, history, and matching filtered exports", async () => {
    reset();
    const html = await renderPage({ month: "2026-10" });
    assert.match(html, /Team call-outs/);
    assert.match(html, /Alex \(inactive\)/);
    assert.match(html, /alex@example.test/);
    assert.match(html, /former@example.test/);
    assert.match(html, /Rounded hours<\/dt><dd[^>]*>3<\/dd>/);
    assert.match(html, /3 call-outs/);
    assert.match(html, /3 hours logged/);
    assert.match(html, /\/api\/admin\/call-outs\/export\?month=2026-10/);
    assert.equal(html.match(/Daily hours \+ formatted CSV<\/a>/g).length, 2);
    assert.equal(html.match(/month=2026-10&amp;format=daily/g).length, 2);
    assert.doesNotMatch(
        html,
        /November support|\/api\/call-outs\/export|>Edit<|>Delete</,
    );

    const member = await renderPage({ userId: "engineer", month: "2026-10" });
    assert.match(member, /Rounded hours<\/dt><dd[^>]*>1<\/dd>/);
    assert.match(member, /userId=engineer&amp;month=2026-10/);
    assert.match(member, /1 hour rounded.*60 minutes worked/);
    assert.doesNotMatch(
        member,
        /Historical support|Admin support|November support|Export results as CSV|Export month as CSV/,
    );
    assert.equal(
        member.match(/userId=engineer&amp;month=2026-10&amp;format=daily/g)
            .length,
        2,
    );
});

test("team exports and links include work in a month with no new entries", async () => {
    reset();
    entries.push(
        entry(
            "carryover",
            "engineer",
            "2026-12-31T23:30",
            "2027-01-01T00:30",
            "Year boundary",
        ),
    );
    try {
        const html = await renderPage({ userId: "engineer" });
        assert.match(html, /Daily hours \+ formatted CSV for 2027-01/);
        assert.match(
            html,
            /userId=engineer&amp;month=2027-01&amp;format=daily/,
        );
        const filtered = await renderPage({
            userId: "engineer",
            month: "2027-01",
        });
        assert.match(filtered, /No call-outs found/);
        assert.match(filtered, /Daily hours \+ formatted CSV for 2027-01/);
        assert.doesNotMatch(
            await renderPage({ userId: "engineer", month: "2026-12" }),
            /Daily hours \+ formatted CSV for 2027-01/,
        );
        assert.doesNotMatch(
            await renderPage({ userId: "inactive" }),
            /Daily hours \+ formatted CSV for 2027-01/,
        );
        const csv = await (
            await GET(request("?userId=engineer&month=2027-01&format=daily"))
        ).text();
        assert.match(csv, /^"Alex"\r\n"work_date"/);
        assert.match(csv, /"2027-01-01","0","30"/);
        assert.match(
            csv,
            /"Normal call-outs"\r\n"No entries\."\r\n""\r\n"Overtime"\r\n"No entries\."$/,
        );
    } finally {
        entries.pop();
    }
});

test("page shows empty and invalid filter states without broadening the log query", async () => {
    reset();
    assert.match(await renderPage({ month: "2025-01" }), /No call-outs found/);
    for (const params of [
        { month: "invalid" },
        { userId: "unknown" },
        { userId: ["admin", "inactive"] },
    ]) {
        state.callOutQueries = [];
        const html = await renderPage(params);
        assert.match(html, /role="alert"/);
        assert.doesNotMatch(
            html,
            /Daily hours \+ formatted CSV|Historical support/,
        );
        assert.equal(state.callOutQueries.length, 0);
    }
});

test("CSV protects member identities and reasons from formulas and escapes quotes and multiline text", async () => {
    reset();
    const { callOutCsv } = await import("../src/lib/call-out-export.ts");
    const csv = callOutCsv(
        [
            {
                ...entries[0],
                reason: '=HYPERLINK("bad")\nsecond line',
                user: { name: "+Formula", email: "@address" },
            },
        ],
        true,
    );
    assert.match(csv, /"'\+Formula","'@address"/);
    assert.match(csv, /"'=HYPERLINK\(""bad""\)\nsecond line"/);
});

test("combined team CSV escapes name headings and reasons and keeps formatted entries on one row", async () => {
    const { teamCallOutDailyCsv } =
        await import("../src/lib/call-out-export.ts");
    const csv = teamCallOutDailyCsv(
        [
            {
                ...entries[0],
                reason: '=HYPERLINK("bad")\nsecond line',
                user: { name: "+Formula\nName", email: "@address" },
            },
        ],
        null,
    );
    assert.match(csv, /^"'\+Formula\nName"\r\n"work_date"/);
    assert.doesNotMatch(csv, /@address|member_name|member_email/);
    assert.match(csv, /"'=HYPERLINK\(""bad""\)\nsecond line"/);
    assert.match(
        csv,
        /"31\/10\/26 \| 23:30 - 00:30 \| =HYPERLINK\(""bad""\) second line"/,
    );
});

test("export links safely encode member IDs and filters accept cleared fields", () => {
    assert.equal(
        teamCallOutExportUrl({ userId: "id&month=other", month: "2026-10" }),
        "/api/admin/call-outs/export?userId=id%26month%3Dother&month=2026-10",
    );
    assert.equal(
        teamCallOutExportUrl(
            { userId: "id&month=other", month: "2026-10" },
            "daily",
        ),
        "/api/admin/call-outs/export?userId=id%26month%3Dother&month=2026-10&format=daily",
    );
    assert.deepEqual(
        parseTeamCallOutFilters({ userId: "", month: "" }).filters,
        { userId: undefined, month: undefined },
    );
});
