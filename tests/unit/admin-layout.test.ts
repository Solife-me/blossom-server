import { assertStringIncludes } from "@std/assert";
import { createElement } from "@hono/hono/jsx";
import { renderToString } from "@hono/hono/jsx/dom/server";
import { AdminLayout, DangerButton, Table, Tbody, Td } from "../../src/admin/layout.tsx";

Deno.test("admin layout renders responsive navigation and card-table markup", async () => {
  const row = createElement(
    "tr",
    null,
    createElement(Td, { label: "Hash", mono: true }, "abc123"),
    createElement(
      Td,
      { label: "Actions" },
      createElement(DangerButton, { onclick: "void 0" }, "Delete"),
    ),
  );
  const table = createElement(Table, null, createElement(Tbody, null, row));
  const layout = createElement(
    AdminLayout,
    { title: "Mobile admin", section: "blobs" },
    table,
  );
  const html = await renderToString(layout);

  assertStringIncludes(html, 'name="viewport" content="width=device-width, initial-scale=1.0"');
  assertStringIncludes(html, "md:flex");
  assertStringIncludes(html, "admin-table-wrap");
  assertStringIncludes(html, "@media (max-width: 767px)");
  assertStringIncludes(html, 'data-label="Hash"');
  assertStringIncludes(html, 'data-label="Actions"');
  assertStringIncludes(html, "min-h-11");
});
