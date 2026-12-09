const test = require("node:test");
const assert = require("node:assert/strict");

const { findThread, THREAD_DEFINITIONS } = require("../src/routes/nasfaqThread");

const news = THREAD_DEFINITIONS.news;
const blankSubjectRoundup = "Welcome to /news/, a thread for news about Hololive and other agencies.<br><br>HoloPro<br><span class=\"quote\">&gt;First hololive item</span>";
const catalog = (...pages) => pages.map((threads, index) => ({ page: index + 1, threads }));

test("the news thread is found by its subject", () => {
  const found = findThread(catalog([{ no: 1, sub: "Other thread" }, { no: 2, sub: "/news/ - Holo news general" }]), news);
  assert.deepEqual(found, { threadId: 2, subject: "/news/ - Holo news general" });
});

test("a blank-subject news thread is found by its opening line", () => {
  const found = findThread(catalog([{ no: 1, sub: "", com: "Just chatting" }], [{ no: 116507601, sub: "", com: blankSubjectRoundup }]), news);
  assert.deepEqual(found, { threadId: 116507601, subject: null });
});

test("a subject match beats an earlier opening-line match", () => {
  const found = findThread(catalog([{ no: 1, com: blankSubjectRoundup }], [{ no: 2, sub: "/news/ - Holo news general" }]), news);
  assert.equal(found.threadId, 2);
});

test("a thread that mentions /news/ only further down is not the news thread", () => {
  const found = findThread(catalog([{ no: 1, sub: "", com: "Anyone else watching?<br>The /news/ thread died" }]), news);
  assert.deepEqual(found, { threadId: 0, subject: null });
});

test("other threads still match on the subject only", () => {
  const found = findThread(catalog([{ no: 1, sub: "", com: "Welcome to /nasfaqg/" }]), THREAD_DEFINITIONS.nasfaq);
  assert.equal(found.threadId, 0);
});
