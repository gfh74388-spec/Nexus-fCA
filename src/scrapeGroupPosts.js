"use strict";

const cheerio = require("cheerio");
const log = require("npmlog");
const utils = require("../utils");

/**
 * Scrape Facebook group posts (and optionally comments) using authenticated session cookies.
 *
 * Usage:
 *   api.scrapeGroupPosts(group, options?, callback?)
 *     - group: number | string | url (e.g. 538225149672523 or "international.students.milano" or full group URL)
 *     - options:
 *         limit: number (default 10)           // number of posts to fetch
 *         includeComments: boolean (default true)
 *         commentsLimit: number (default 50)   // max comments per post (first page only)
 *         maxPages: number (default 5)         // max feed pages to walk while collecting permalinks
 *         concurrency: number (default 3)      // parallel fetches of post details
 *
 * Notes:
 * - Uses mbasic.facebook.com which is more stable to parse and faster
 * - Honors Nexus-FCA safety limiter for human-like delays (low detection risk)
 */
module.exports = function (defaultFuncs, api, ctx) {
	function delay(ms) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	async function fetch(url) {
		const res = await defaultFuncs.get(url, ctx.jar, {});
		if (!res || res.statusCode !== 200) {
			throw new Error("HTTP error: " + (res ? res.statusCode : "unknown"));
		}
		return res.body.toString();
	}

	function normalizeGroup(group) {
		if (typeof group === "number" || (/^\d+$/).test(String(group))) {
			return String(group);
		}
		if (typeof group === "string") {
			const s = group.trim();
			if (/facebook\.com\/groups\//i.test(s)) {
				const m = s.match(/facebook\.com\/groups\/([^/?#]+)/i);
				if (m && m[1]) return m[1];
			}
			return s;
		}
		throw new Error("Invalid group identifier");
	}

	function extractPostPermalinks(html) {
		const $ = cheerio.load(html);
		const set = new Map();
		$('a[href*="/groups/"]').each((_, el) => {
			const hrefRaw = $(el).attr("href") || "";
			if (!hrefRaw) return;
			let href = hrefRaw;
			if (href.startsWith("/")) href = "https://mbasic.facebook.com" + href;

			// Accept only permalink styles
			let postId = null;
			const m1 = href.match(/permalink\/(\d+)/);
			const m2 = href.match(/[?&]id=(\d+)/);
			if (m1) postId = m1[1];
			else if (m2) postId = m2[1];
			if (!postId) return;

			if (!set.has(postId)) {
				set.set(postId, { postId, permalink: href });
			}
		});
		return Array.from(set.values());
	}

	function findNextFeedUrl(html) {
		const $ = cheerio.load(html);
		let nextHref = null;

		// Prefer anchors with common "see more" texts across locales
		const seeMoreRegex = /(see more|show more|عرض المزيد|المزيد|ver más|voir plus|weitere|もっと見る|показать ещё|ดูเพิ่มเติม)/i;
		$("a").each((_, a) => {
			const text = ($(a).text() || "").toLowerCase();
			const h = $(a).attr("href") || "";
			if (h && h.includes("/groups/") && h.includes("view=group")) {
				if (seeMoreRegex.test(text)) {
					nextHref = h;
				}
			}
		});

		// Fallback: last anchor with view=group
		if (!nextHref) {
			const anchors = $('a[href*="/groups/"][href*="view=group"]').toArray();
			if (anchors.length) nextHref = $(anchors[anchors.length - 1]).attr("href");
		}
		if (!nextHref) return null;
		if (nextHref.startsWith("/")) return "https://mbasic.facebook.com" + nextHref;
		return nextHref;
	}

	async function collectFeedPermalinks(groupPath, limit, maxPages) {
		const permalinks = [];
		let url = `https://mbasic.facebook.com/groups/${groupPath}?view=group`;
		let pageCount = 0;

		while (permalinks.length < limit && pageCount < maxPages) {
			const html = await fetch(url);
			const batch = extractPostPermalinks(html);
			for (const p of batch) {
				if (permalinks.find((v) => v.postId === p.postId)) continue;
				permalinks.push(p);
				if (permalinks.length >= limit) break;
			}
			pageCount++;

			const nextUrl = findNextFeedUrl(html);
			if (!nextUrl) break;

			// Safety: human-like delay between feed pages
			try {
				const d = utils.smartSafetyLimiter.getSafeDelay(ctx.userID, "browsing");
				await delay(d);
			} catch (_) {
				await delay(500);
			}
			url = nextUrl;
		}
		return permalinks.slice(0, limit);
	}

	function extractPostMeta($) {
		const container = $("#m_story_permalink_view");
		const authorAnchor = container.length ? container.find("h3 a").first() : $("h3 a").first();
		const authorName = (authorAnchor.text() || "").trim() || null;
		const authorLink = authorAnchor.attr("href") || null;

		let contentText = "";
		if (container.length) {
			// Remove typical non-content blocks
			container.find("h3, footer, form").remove();
			contentText = utils.cleanHTML(container.text().trim());
		} else {
			contentText = utils.cleanHTML($("body").text().trim());
		}

		// Timestamp heuristic
		const timeText = ($("#m_story_permalink_view abbr").first().text() || $("abbr").first().text() || $("small").first().text() || "").trim() || null;

		return { authorName, authorLink, contentText, time: timeText };
	}

	function extractComments($, limit) {
		const comments = [];
		const root = $("#m_story_permalink_view");
		const candidates = root.length ? root.find("div") : $("div");

		for (let i = 0; i < candidates.length; i++) {
			const el = candidates[i];
			const $el = $(el);
			const h3 = $el.find("h3").first();
			const txtNode = $el.find("span").first();

			if (h3.length && txtNode.length) {
				const author = (h3.text() || "").trim();
				const text = utils.cleanHTML((txtNode.text() || "").trim());
				if (author && text) {
					const link = h3.find("a").attr("href") || null;
					const time = ($el.find("abbr").first().text() || $el.find("small").first().text() || "").trim() || null;
					comments.push({ author, authorLink: link, text, time });
				}
			}
			if (comments.length >= limit) break;
		}
		return comments;
	}

	async function fetchPostDetails(permalink, opts) {
		const html = await fetch(permalink);
		const $ = cheerio.load(html);
		const meta = extractPostMeta($);
		const comments = opts.includeComments !== false ? extractComments($, opts.commentsLimit || 50) : [];
		return {
			postId: null, // filled by caller
			permalink,
			authorName: meta.authorName,
			authorLink: meta.authorLink,
			content: meta.contentText,
			time: meta.time,
			comments
		};
	}

	return async function scrapeGroupPosts(group, options, callback) {
		let resolveFunc, rejectFunc;
		const returnPromise = new Promise((resolve, reject) => {
			resolveFunc = resolve;
			rejectFunc = reject;
		});

		if (utils.getType(options) === "Function" || utils.getType(options) === "AsyncFunction") {
			callback = options;
			options = {};
		}
		options = options || {};
		if (typeof callback !== "function") {
			callback = (err, data) => {
				if (err) return rejectFunc(err);
				resolveFunc(data);
			};
		}

		const limit = Number(options.limit) > 0 ? Number(options.limit) : 10;
		const commentsLimit = Number(options.commentsLimit) > 0 ? Number(options.commentsLimit) : 50;
		const maxPages = Number(options.maxPages) > 0 ? Number(options.maxPages) : 5;
		const concurrency = Number(options.concurrency) > 0 ? Number(options.concurrency) : 3;
		const includeComments = options.includeComments !== false;

		try {
			// Ensure session is alive
			await utils.checkLiveCookie(ctx, defaultFuncs);

			const groupPath = normalizeGroup(group);
			const permalinks = await collectFeedPermalinks(groupPath, limit, maxPages);

			// Concurrency control
			const queue = permalinks.slice(0, limit);
			const results = [];
			let index = 0;

			async function worker() {
				while (index < queue.length) {
					const current = queue[index++];
					try {
						const detail = await fetchPostDetails(current.permalink, { includeComments, commentsLimit });
						detail.postId = current.postId;
						results.push(detail);
					} catch (e) {
						log.error("scrapeGroupPosts", e.message || e);
					}
					// Human-like delay
					try {
						const d = utils.smartSafetyLimiter.getSafeDelay(ctx.userID, "reading");
						await delay(d);
					} catch (_) {
						await delay(500);
					}
				}
			}

			const workers = [];
			for (let i = 0; i < Math.min(concurrency, queue.length); i++) {
				workers.push(worker());
			}
			await Promise.all(workers);

			const payload = {
				group: groupPath,
				count: results.length,
				posts: results
			};
			return callback(null, payload);
		} catch (err) {
			log.error("scrapeGroupPosts", err.message || err);
			return callback(err);
		}
		return returnPromise;
	};
};