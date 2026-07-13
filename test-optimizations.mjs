import { chromium } from "playwright";

const BASE = "http://127.0.0.1:8787/";
const LOGO_URL = "https://nos.netease.com/ysf/1d06b67d87ce6a7b5c9e501bf9d84054.png";

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name} ${detail ? "-> " + detail : ""}`);
  }
}

const browser = await chromium.launch();
const page = await browser.newPage();

// Mock backend endpoints so we can drive the UI without real credentials.
await page.route("**/api/list", (route) =>
  route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ files: [], pageNum: 0, pageSize: 10, hasMore: false }),
  }),
);
await page.route("**/api/direct", (route) =>
  route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      urls: [
        { fid: "1", url: "https://download.pan.wo.cn/abc/def1?sign=xxx" },
        { fid: "2", url: "https://tjdownload.pan.wo.cn/abc/def2?sign=yyy" },
      ],
    }),
  }),
);

await page.goto(BASE, { waitUntil: "networkidle" });

// ---- Test1: pageSize default 10, options only 10/50/100 ----
const pageSizeValues = await page.$$eval("#pageSizeSel option", (opts) => opts.map((o) => o.value));
check("pageSize options === [10,50,100]", JSON.stringify(pageSizeValues) === JSON.stringify(["10", "50", "100"]), JSON.stringify(pageSizeValues));
const selectedPageSize = await page.$eval("#pageSizeSel", (s) => s.value);
check("default pageSize is 10", selectedPageSize === "10", selectedPageSize);

// ---- Test1b: pager text has NO "可能还有更多" ----
// Trigger a list load via the token field so renderPager runs.
await page.fill("#token", "test-token");
await page.$eval("#token", (el) => el.blur());
await page.waitForFunction(() => {
  const t = document.getElementById("pageInfo")?.textContent || "";
  return t.includes("第");
}, null, { timeout: 5000 }).catch(() => {});
const pageInfo = await page.$eval("#pageInfo", (el) => el.textContent.trim());
check("pager shows '第 1 页'", pageInfo === "第 1 页", pageInfo);
check("pager has NO '可能还有更多'", !pageInfo.includes("可能还有更多"), pageInfo);

// ---- Test2: batch share -> direct links start with download.pan.wo.cn ----
await page.evaluate(() => {
  const items = [
    { id: "1", fid: "f1", type: 1, name: "a.txt" },
    { id: "2", fid: "f2", type: 1, name: "b.txt" },
  ];
  return showShareResult({ shareUrl: "https://pan.wo.cn/share/x", shareCode: "1234" }, items, "");
});
await page.waitForSelector("#shareResultMask", { state: "visible" });
const batchDirect = await page.$$eval(
  "#shareResultBody a",
  (as) => as.map((a) => a.getAttribute("href")).filter((h) => h && (h.includes("download.pan.wo.cn") || h.includes("pan.wo.cn/download") || h.includes("tjdownload.pan.wo.cn"))),
);
check("batch share has >=1 download.pan.wo.cn 直链", batchDirect.length >= 1, JSON.stringify(batchDirect));
check("ALL batch 直链 start with download.pan.wo.cn", batchDirect.length >= 1 && batchDirect.every((h) => /download\.pan\.wo\.cn|tjdownload\.pan\.wo\.cn/.test(h)), JSON.stringify(batchDirect));

// ---- Test3: sharing a FOLDER -> NO download.pan.wo.cn 直链 ----
await page.evaluate(() => {
  const items = [{ id: "3", fid: "f3", type: 0, name: "我的文件夹" }];
  return showShareResult({ shareUrl: "https://pan.wo.cn/share/y", shareCode: "5678" }, items, "");
});
await page.waitForSelector("#shareResultMask", { state: "visible" });
const folderDirect = await page.$$eval(
  "#shareResultBody a",
  (as) => as.map((a) => a.getAttribute("href")).filter((h) => h && /download\.pan\.wo\.cn|tjdownload\.pan\.wo\.cn/.test(h)),
);
check("folder share has NO download.pan.wo.cn 直链", folderDirect.length === 0, JSON.stringify(folderDirect));

await browser.close();
console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
