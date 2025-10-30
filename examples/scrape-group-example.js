const login = require('../index');
const fs = require('fs');
const path = require('path');

/**
 * Example: Scrape Facebook group posts + comments using Nexus-FCA session.
 *
 * Usage:
 *   node examples/scrape-group-example.js <GROUP_ID_OR_URL> <APPSTATE_JSON_PATH>
 *
 * Environment alternatives:
 *   GROUP=538225149672523 APPSTATE=./appstate.json node examples/scrape-group-example.js
 *   COOKIES_JSON='[{"key":"c_user","value":"...","domain":"facebook.com","path":"/"}, ...]'
 *
 * Output:
 *   Creates a JSON file in the current directory with scraped data.
 */
async function run() {
  const groupArg = process.env.GROUP || process.argv[2] || '538225149672523';
  const cookiesPath = process.env.APPSTATE || process.argv[3];

  let appstate = null;
  if (cookiesPath) {
    try {
      appstate = JSON.parse(fs.readFileSync(cookiesPath, 'utf8'));
    } catch (e) {
      console.error('Failed to read APPSTATE file:', e.message);
      process.exit(1);
    }
  } else if (process.env.COOKIES_JSON) {
    try {
      appstate = JSON.parse(process.env.COOKIES_JSON);
    } catch (e) {
      console.error('Invalid COOKIES_JSON env:', e.message);
      process.exit(1);
    }
  }

  if (!appstate || !Array.isArray(appstate) || appstate.length === 0) {
    console.error('Appstate cookies are required. Provide a file path or COOKIES_JSON env.');
    process.exit(1);
  }

  try {
    const api = await login({ appState: appstate });
    const limit = parseInt(process.env.LIMIT || '5', 10);
    const includeComments = process.env.NO_COMMENTS ? false : true;
    const commentsLimit = parseInt(process.env.COMMENTS_LIMIT || '50', 10);
    const concurrency = parseInt(process.env.CONCURRENCY || '3', 10);

    const result = await api.scrapeGroupPosts(groupArg, {
      limit,
      includeComments,
      commentsLimit,
      concurrency
    });

    const outFile = path.join(process.cwd(), `scrape_${String(groupArg).replace(/[^a-zA-Z0-9_.-]/g, '_')}_${Date.now()}.json`);
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
    console.log('Scrape completed. Output file:', outFile);
  } catch (err) {
    console.error('Scrape failed:', err.message || err);
    process.exit(1);
  }
}

if (require.main === module) {
  run();
}

module.exports = run;