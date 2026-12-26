import { chromium, type Browser } from "playwright-core";
import { afterAll } from "vite-plus/test";

/** Share only the process within a suite. Callers own a fresh context for each test. */
export function testChromium(args: string[] = ["--disable-gpu"]) {
  let browser: Promise<Browser> | undefined;
  afterAll(async () => {
    if (browser) await (await browser).close();
  });
  return () => (browser ??= chromium.launch({ headless: true, args }));
}
