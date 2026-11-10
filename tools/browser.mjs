/**
 * Which browser the headless tooling drives, and saying so out loud.
 *
 * Every suite and script that launches Playwright used to carry its own copy of
 * this list, twelve in all, and each one tried a system Chrome *first*:
 *
 *     const CHROME = process.env.CHROME_PATH || [
 *       '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ...
 *     ].find((p) => existsSync(p));
 *
 * The comment above one of them read "prefer Playwright's own browser if it has
 * been installed; otherwise fall back to a system Chrome" — which is the right
 * rule, and the opposite of what the code did. The intent was never wrong; the
 * order was.
 *
 * WHY THE ORDER MATTERS
 *
 * Playwright talks to a browser over CDP, and it bundles the build it was
 * written against. A system Chrome auto-updates and will eventually move far
 * enough ahead that the protocol no longer lines up. On 9 Nov 2026 this machine
 * reached that point: system Chrome 156.0.8078.80 against Playwright 1.62.1,
 * which ships 151.0.7922.34. The browser died about thirty seconds into every
 * run, and because three suites share one launcher it presented as 41 failures
 * across `app`, `memory/leaks` and `layout/audit` — none of which had anything
 * to do with a browser. Two of those were misread as product bugs before the
 * version gap was found.
 *
 * So the bundled build goes first. It is matched by construction and it does not
 * move on its own. A system Chrome stays as the fallback, because the original
 * intent is worth keeping: somebody who has not run `npx playwright install`
 * should still be able to run the suite.
 *
 * WHY IT ANNOUNCES ITSELF
 *
 * The silence was the real defect. Nothing printed which browser it had picked,
 * so a mismatch had no signature at all — the one run that *was* legible after
 * the fact was legible only because a throwaway script happened to print
 * `browser: Google Chrome for Testing 151.0.7922.34` as its first line. One line
 * per process, with the version and where it came from, is what turns the next
 * occurrence of this from a day into a minute.
 *
 * A fallback to system Chrome warns, because that is the configuration that
 * breaks and it breaks without explanation.
 */

import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

/** Where a system Chrome lives, in the order worth trying. */
const SYSTEM_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

/**
 * Resolves the browser to drive.
 *
 * `CHROME_PATH` still wins, because pinning a specific build by hand is exactly
 * what somebody debugging a version problem needs to be able to do.
 */
function resolveBrowser() {
  if (process.env.CHROME_PATH) {
    return { path: process.env.CHROME_PATH, from: 'CHROME_PATH' };
  }

  // Playwright resolves this from its own registry, so it carries no build
  // number for anyone to hardcode and nothing to go stale on an upgrade.
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return { path: bundled, from: 'playwright' };
  } catch {
    // Throws when no browsers have been downloaded. Not an error here: it is
    // the case the system fallback exists for.
  }

  const system = SYSTEM_PATHS.find((p) => existsSync(p));
  if (system) return { path: system, from: 'system' };

  // Nothing found. Launching with no executablePath lets Playwright raise its
  // own error, which names the install command. Ours would be a worse copy.
  return { path: null, from: 'none' };
}

/** What a browser calls itself, or null if asking fails. */
function versionOf(path) {
  try {
    return execFileSync(path, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
  } catch {
    return null;
  }
}

let announced = false;

/**
 * Options to hand `chromium.launch`, spreadable alongside `args` and the rest.
 *
 *     const browser = await chromium.launch(launchOptions());
 *     const browser = await chromium.launch({ ...launchOptions(), args: [...] });
 *
 * Announces the choice once per process, on first call.
 */
export function launchOptions() {
  const { path, from } = resolveBrowser();

  if (!announced) {
    announced = true;
    if (!path) {
      console.log('browser: none found — Playwright will say what to install');
    } else {
      const version = versionOf(path) || 'version unknown';
      console.log(`browser: ${version} (${from})`);
      if (from === 'system') {
        console.log('  warning: a system Chrome auto-updates and is not matched to '
          + 'Playwright. If runs start dying partway through for no stated reason, '
          + 'this is the first thing to suspect — run `npx playwright install chromium`.');
      }
    }
  }

  return path ? { executablePath: path } : {};
}
