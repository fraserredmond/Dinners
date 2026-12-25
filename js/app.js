/* Dinners - the phone app. Plain script, no build step. It talks to the Dinner recipes
 * Sheet's Apps Script web app (doPost in Code.gs); the URL and secret stay on this phone. */
"use strict";

/* ---------------- talking to the Sheet ---------------- */
/* Settings live only on this phone (localStorage): the web app URL and the secret. */
var SETTINGS_KEY = "dinners.settings";
function getSettings() {
	try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {}; } catch (e) { return {}; }
}
function saveSettings(s) {
	try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (e) { /* private window */ }
}
var badgeName = "";

/**
 * Asks the Sheet's web app for something: a POST with a text/plain JSON body,
 * which keeps the browser from sending a CORS preflight that Apps Script can't answer.
 */
/* the spinner in the top-right corner: shown while the Sheet or calendar is being asked */
var busyCount = 0, busyTimer = null;
function busyTrack(promise) {
	var el = document.getElementById("busy");
	busyCount++;
	if (el && busyCount === 1) {
		clearTimeout(busyTimer);
		busyTimer = setTimeout(function () { if (busyCount > 0) el.hidden = false; }, 150); // not for a blink
	}
	var done = function () {
		busyCount = Math.max(0, busyCount - 1);
		if (el && busyCount === 0) { clearTimeout(busyTimer); el.hidden = true; }
	};
	promise.then(done, done);
	return promise;
}

/** Asks the Sheet. opts.quiet: work in the background (getting screens ready), so no spinner. */
function call(action, extra, opts) {
	if (!(opts && opts.quiet)) return busyTrack(callSheet(action, extra));
	return callSheet(action, extra);
}

function callSheet(action, extra) {
	var s = getSettings();
	if (!s.url || !s.secret) return Promise.reject(Object.assign(new Error("This phone isn't set up yet."), { code: "NO_SETUP" }));
	var body = Object.assign({ secret: s.secret, action: action }, extra || {});
	var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
	var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 45000);
	return fetch(s.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body), redirect: "follow", signal: ctrl ? ctrl.signal : undefined })
		.catch(function () { throw Object.assign(new Error("Couldn't reach the Sheet. Check the phone's internet connection."), { code: "NETWORK" }); })
		.then(function (res) {
			return res.json().catch(function () { throw Object.assign(new Error("The Sheet's web app sent something unexpected. Is the web app URL right?"), { code: "BAD_RESPONSE" }); });
		})
		.then(function (j) {
			if (!j || !j.ok) throw Object.assign(new Error((j && j.message) || "Something went wrong"), { code: (j && j.error) || "UNKNOWN" });
			if (j.data && j.data.badge) { badgeName = j.data.badge; try { localStorage.setItem("dinners.badge", badgeName); } catch (e) { /* ignore */ } }
			return j.data;
		})
		.finally(function () { clearTimeout(timer); });
}
try { badgeName = localStorage.getItem("dinners.badge") || ""; } catch (e) { badgeName = ""; }
function badgeText(extra) { return "\u2713 " + (badgeName || "Marked") + (extra || ""); }

/* ---------------- quick screens: the last copy at once, then the fresh one ----------------
 * Each answer from the Sheet is kept on this phone. A screen shows the kept copy straight away
 * and swaps in the new one when the Sheet answers (a few seconds), if anything changed. */
var STORE = "dinners.c.";
var screenToken = 0; // goes up on every screen change, so a late answer doesn't draw over another screen

function storeKey(action, extra) { return STORE + action + ":" + JSON.stringify(extra || {}); }
/** A kept answer and when it came from the Sheet: { at (ms, or null if not known), data } */
function storeEntry(key) {
	try {
		var v = localStorage.getItem(key);
		if (!v) return null;
		var o = JSON.parse(v);
		return o && o.v === 2 ? { at: o.at, data: o.data } : { at: null, data: o };
	} catch (e) { return null; }
}
function storeGet(key) { var e = storeEntry(key); return e ? e.data : null; }
function storePut(key, data, at) {
	var text = JSON.stringify({ v: 2, at: at || Date.now(), data: data });
	try { localStorage.setItem(key, text); } catch (e) {
		storeForget(["recipe"]); // full: recipes are the biggest and the easiest to fetch again
		try { localStorage.setItem(key, text); } catch (e2) { /* fine: it's only a speed-up */ }
	}
}
/** Forgets kept answers: all of them, or those for some actions ("week", 'recipe:{"id":"x"'). */
function storeForget(prefixes) {
	try {
		Object.keys(localStorage).forEach(function (k) {
			if (k.indexOf(STORE) !== 0) return;
			if (!prefixes || prefixes.some(function (p) { return k.indexOf(STORE + p + (p.indexOf(":") === -1 ? ":" : "")) === 0; })) localStorage.removeItem(k);
		});
	} catch (e) { /* nothing kept */ }
}
/** After any change to the dinners: the kept week, plan and shopping list are out of date. */
function changed() {
	cache.week = null;
	cache.plan = null;
	storeForget(["week"]);
	// the shopping lists are asked for again, but one holding changes the Sheet hasn't got yet (no
	// signal in the shop) is kept: they go onto the new list when it comes
	try {
		Object.keys(localStorage).forEach(function (k) {
			if (k.indexOf(STORE + "shopping:") !== 0) return;
			var e = storeEntry(k);
			if (!(e && e.data && e.data.pending && e.data.pending.length)) localStorage.removeItem(k);
		});
	} catch (e) { /* nothing kept */ }
}

/*
 * Swaps go to the calendar one at a time, in the order they were made: two quick drags (Mon with
 * Wed, then Wed with Fri) could otherwise arrive the other way round and end differently from the
 * screen. If one fails, the ones after it (made on top of it) aren't sent either.
 */
var swapChain = Promise.resolve();
function swapQueued(keyA, keyB, seenA, seenB) {
	var p = swapChain.then(function () { return call("swapDays", { dayA: keyA, dayB: keyB, expectA: seenA, expectB: seenB }); });
	swapChain = p;
	p.catch(function () { if (swapChain === p) swapChain = Promise.resolve(); });
	return p;
}

/**
 * What a night was showing when it's changed, sent with the change: if the calendar has something
 * else by then (another phone changed it), the Sheet does nothing and answers CHANGED.
 */
function expectOf(dinner) { return dinner && dinner.title ? { title: dinner.title, recipeId: dinner.recipeId || null } : null; }
/** Why a change wasn't made: the Sheet's own words when the night had changed, else after `start`. */
function whyNot(start, e) { return e.code === "CHANGED" ? e.message : start + e.message; }

/**
 * Loads a screen: render(data, fresh) runs at once with the kept copy (fresh = false), then
 * with the Sheet's answer if it differs. failed(error) runs only if there's nothing to show.
 */
function quick(action, extra, render, failed) {
	var key = storeKey(action, extra);
	var token = screenToken;
	var kept = keptEntry(action, extra);
	var old = kept && kept.data;
	var shown = old ? JSON.stringify(old) : null;
	if (old) {
		try { render(old, false, kept.at); } catch (e) { shown = null; }
	}
	return call(action, extra).then(function (data) {
		storePut(key, data);
		if (token !== screenToken) return;
		if (JSON.stringify(data) === shown) return;
		var y = window.scrollY;
		render(data, true, Date.now());
		if (shown) window.scrollTo(0, y);
	}).catch(function (e) {
		if (token !== screenToken) return;
		// a phone that's set up wrong must say so, even with an old copy to show; anything else
		// (no signal, Google sending an error page) leaves the copy up, saying how old it is
		if (!shown || /SECRET|SETUP/.test(e.code || "")) failed(e);
		else staleNote(kept.at);
	});
}

/** A line at the top of the screen that stays: what's shown is a copy the Sheet hasn't confirmed. */
function staleNote(at) {
	var old = main.querySelector(".stale");
	if (old) old.remove();
	main.insertBefore(el("div", { class: "stale", role: "status" },
		el("b", null, "Couldn't check the Sheet. "), "This is the copy from " + (at ? whenText(at) : "an earlier visit") + "; it may be out of date."), main.firstChild);
}

/** 1700000000000 -> "Mon 9 Nov, 18:02" (or "today, 18:02") */
function whenText(ms) {
	var d = new Date(ms);
	var day = londonKey(d) === londonToday() ? "today" : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" });
	return day + ", " + d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

/** Today in London as "YYYY-MM-DD", from the phone's own clock (not from a kept copy). */
function londonKey(d) {
	try {
		var parts = {};
		new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d)
			.forEach(function (p) { parts[p.type] = p.value; });
		if (parts.year && parts.month && parts.day) return parts.year + "-" + parts.month + "-" + parts.day;
	} catch (e) { /* an old browser: the phone's own time zone */ }
	return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function londonToday() { return londonKey(new Date()); }

/** "2026-11-13" plus n days (n can be negative). */
function addDaysKey(key, n) {
	var p = String(key).split("-").map(Number);
	return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10);
}
/** Days from key a to key b. */
function daysBetween(a, b) {
	var pa = String(a).split("-").map(Number), pb = String(b).split("-").map(Number);
	return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 864e5);
}
/** "2026-11-13" -> "Fri 13 Nov" (plus n days first, if given) */
function dayText(key, plus) {
	var k = plus ? addDaysKey(key, plus) : key;
	var p = String(k).split("-").map(Number);
	var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
	return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()] + " " + p[2] + " " +
		["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][p[1] - 1];
}

/**
 * Is a kept answer still about the week it was asked for? "This week" and "next week" move on
 * every Friday, so the copy kept as this week on Thursday night is last week by Friday morning.
 */
function stillCurrent(action, extra, data) {
	if (!data) return false;
	var today = londonToday();
	if (action === "week") {
		if (!data.days || !data.days.length) return false;
		var t = addDaysKey(today, 7 * (Number(extra && extra.offset) || 0));
		return data.days[0].key <= t && t <= data.days[data.days.length - 1].key;
	}
	if (action === "shopping") return Boolean(data.weeks && data.weeks[0] && data.weeks[1]) && data.weeks[0].start <= today && today < data.weeks[1].start;
	return true;
}

/** The kept answer for a screen, if it's still about the right week (else null: ask the Sheet). */
function keptEntry(action, extra) {
	if (action === "shopping") tidyShopCopies();
	var e = storeEntry(storeKey(action, extra));
	return e && stillCurrent(action, extra, e.data) ? e : null;
}

/**
 * The shopping lists are kept as "this week" and "next week". Once a new week starts, the one
 * kept as next week is this week's: it's moved there, with any changes not saved yet, rather
 * than being shown under the wrong week or written over. A week that's over is dropped.
 */
function tidyShopCopies() {
	var today = londonToday();
	[1, 0].forEach(function (o) {
		var key = storeKey("shopping", { offset: o });
		var e = storeEntry(key);
		var s = e && e.data;
		if (!s || stillCurrent("shopping", null, s)) return;
		try { localStorage.removeItem(key); } catch (x) { /* nothing kept */ }
		if (!s.weeks || !s.weeks[0] || !s.week) return;
		var since = daysBetween(s.weeks[0].start, today);
		if (since < 0) return; // the phone's clock went back
		var thisStart = addDaysKey(s.weeks[0].start, 7 * Math.floor(since / 7));
		var n = s.week.start === thisStart ? 0 : s.week.start === addDaysKey(thisStart, 7) ? 1 : -1;
		if (n === -1) return; // that week is over
		var to = storeKey("shopping", { offset: n });
		var there = storeEntry(to);
		if (there && stillCurrent("shopping", null, there.data)) return; // already fetched since
		s.offset = n;
		s.weeks = [thisStart, addDaysKey(thisStart, 7)].map(function (k) { return { start: k, range: dayText(k) + " \u2013 " + dayText(k, 6) }; });
		storePut(to, s, e.at);
	});
}

/**
 * Which day is tonight, and which have gone, worked out here from each day's date: a kept copy
 * of the week says "today" as it was when it was fetched, which could be days ago.
 */
function freshDays(w) {
	if (!w || !w.days) return w;
	if (w.servedToday === undefined) {
		var t = w.days.filter(function (d) { return d.isToday; })[0];
		w.servedToday = t ? t.key : null; // the day the Sheet called today (tonight's photo is for that day)
	}
	var today = londonToday();
	w.days.forEach(function (d) { d.isToday = d.key === today; d.isPast = d.key < today; });
	return w;
}

/** Fetches a few likely next screens in the background, at most every 10 minutes. */
var lastPrefetch = 0;
function prefetch(w) {
	if (Date.now() - lastPrefetch < 10 * 60 * 1000 || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
	lastPrefetch = Date.now();
	var jobs = [["recipes", {}], ["shopping", { offset: shopOffset }]];
	(w.days || []).forEach(function (d) {
		if (d.key === londonToday() && d.dinner && d.dinner.recipeId) jobs.unshift(["recipe", { id: d.dinner.recipeId, day: d.key }]);
	});
	jobs.forEach(function (j) {
		call(j[0], j[1], { quiet: true }).then(function (data) { storePut(storeKey(j[0], j[1]), data); }).catch(function () { /* try again later */ });
	});
}

/* photos kept in the Sheet ("sheet:<id>") are fetched once and kept on the phone: they never change */
var PHOTO_CACHE = "dinners-photos";
var photoMemory = {};
function sheetPhoto(pid) {
	if (photoMemory[pid]) return photoMemory[pid];
	var url = "photo/" + pid;
	var fromStore = typeof caches !== "undefined"
		? caches.open(PHOTO_CACHE).then(function (c) { return c.match(url).then(function (hit) { return hit ? hit.text() : null; }); }).catch(function () { return null; })
		: Promise.resolve(null);
	photoMemory[pid] = fromStore.then(function (text) {
		if (text) return text;
		return call("sheetPhoto", { pid: pid }).then(function (res) {
			if (!res.photo) return null;
			if (typeof caches !== "undefined") caches.open(PHOTO_CACHE).then(function (c) { return c.put(url, new Response(res.photo)); }).catch(function () { /* fine */ });
			return res.photo;
		});
	}).catch(function () { delete photoMemory[pid]; return null; });
	return photoMemory[pid];
}

/* ---------------- small helpers ---------------- */
var ICONS = {
	week: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/></svg>',
	recipes: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4h12a4 4 0 0 1 4 4v12H8a4 4 0 0 1-4-4z"/><path d="M8 9h8M8 13h6"/></svg>',
	shopping: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4h2l2.4 11h11l2-8H6.2"/><circle cx="9" cy="19.5" r="1.5"/><circle cx="17" cy="19.5" r="1.5"/></svg>',
	back: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
	edit: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>',
	cog: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
	bake: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 21h18"/><path d="M5 21v-7a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7"/><path d="M5 16c1.5 1 3 1 4.5 0s3-1 4.5 0 3 1 5 0"/><path d="M12 12V8"/><path d="M12 5.5a1 1 0 1 0 0-.01"/></svg>',
	plus: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4M12 12v6M9 15h6"/></svg>',
	print: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9V3h12v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v7H6z"/></svg>',
	camera: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/></svg>',
	open: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
	swap: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13l-3-3M20 16H7l3 3"/></svg>'
};

/** el("div", { class: "x", onclick: fn }, child, "text", ...) - text is never parsed as HTML */
function el(tag, attrs) {
	var e = document.createElement(tag);
	attrs = attrs || {};
	Object.keys(attrs).forEach(function (k) {
		var v = attrs[k];
		if (v === null || v === undefined || v === false) return;
		if (k.slice(0, 2) === "on") e.addEventListener(k.slice(2), v);
		else if (k === "html") e.innerHTML = v; // only our own fixed icon markup
		else e.setAttribute(k, v === true ? "" : v);
	});
	for (var i = 2; i < arguments.length; i++) add(e, arguments[i]);
	return e;
}
function add(parent, c) {
	if (c === null || c === undefined || c === false) return;
	if (Array.isArray(c)) { c.forEach(function (x) { add(parent, x); }); return; }
	parent.appendChild(typeof c === "object" ? c : document.createTextNode(String(c)));
}
/** A photo that hides itself if it can't load. "sheet:<id>" photos come from the phone's store. */
function photo(src, alt) {
	if (/^sheet:/.test(src || "")) {
		var img = el("img", { alt: alt || "", class: "loadingimg", onerror: function (e) { e.target.remove(); } });
		sheetPhoto(src.slice(6)).then(function (data) { if (data) { img.src = data; img.classList.remove("loadingimg"); } else img.remove(); });
		return img;
	}
	return el("img", { src: src, alt: alt || "", onerror: function (e) { e.target.remove(); } });
}
function icon(name) { return el("span", { html: ICONS[name], style: "display:inline-flex" }); }
function chips(r, withCarbs) {
	return el("div", { class: "chips" },
		r.marked ? el("span", { class: "chip marked" }, badgeText()) : null,
		r.minutes ? el("span", { class: "chip" }, r.minutes + " min") : null,
		(r.types || []).map(function (t) { return el("span", { class: "chip" }, TYPE_LABELS[t] || t); }),
		withCarbs && r.carbsPer100g !== null && r.carbsPer100g !== undefined ? el("span", { class: "chip carbs" }, r.carbsPer100g + "g carbs per 100g") : null);
}
/* ---------------- filters (Recipes list and Plan) ---------------- */
var TYPES = ["chicken", "beef", "pork", "fish", "soup", "vegetarian", "salad", "baking"];
var TYPE_LABELS = { chicken: "Chicken", beef: "Beef", pork: "Pork", fish: "Fish", soup: "Soup", vegetarian: "Vegetarian", salad: "Salad", baking: "Baking" };
var TIMES = [0, 20, 30, 45];
var NO_COOKING = ["Takeaway", "Out", "Leftovers"];

function newFilter() { return { types: [], maxMin: 0, marked: false, noPhoto: false }; }

function matchFilter(r, f) {
	if (f.types.length && !(r.types || []).some(function (t) { return f.types.indexOf(t) !== -1; })) return false;
	if (f.maxMin && !(r.minutes && r.minutes <= f.maxMin)) return false;
	if (f.marked && !r.marked) return false;
	if (f.noPhoto && r.hasPhoto) return false;
	return true;
}

function filterCount(f) { return f.types.length + (f.maxMin ? 1 : 0) + (f.noPhoto ? 1 : 0); }

/**
 * The filter bar: "Filters" (opens types and time), the badge-only toggle and, on the
 * Recipes list, "No photo". items: the recipes, to show only types that are in use.
 * extra: more controls for the first row (the sort). onChange runs after every tap.
 */
function filterBar(f, items, opts, onChange) {
	var open = filterCount(f) > 0 && opts.startOpen;
	var wrap = el("div", { class: "filters" });
	var draw = function () {
		wrap.textContent = "";
		var n = filterCount(f);
		var toggle = function (label, on, fn, cls) {
			return el("button", { type: "button", class: "toggle" + (cls ? " " + cls : ""), "aria-pressed": String(on), onclick: function () { fn(); draw(); onChange(); } }, label);
		};
		var row = el("div", { class: "frow" },
			el("button", { type: "button", class: "toggle fbtn", "aria-expanded": String(open), onclick: function () { open = !open; draw(); } },
				"Filters" + (n ? " (" + n + ")" : ""), el("span", { class: "caret", "aria-hidden": "true" }, open ? "\u25b4" : "\u25be")),
			toggle(badgeText(" only"), f.marked, function () { f.marked = !f.marked; }, "marked"),
			opts.extra || null);
		wrap.appendChild(row);
		if (!open) return;
		var used = TYPES.filter(function (t) { return items.some(function (r) { return (r.types || []).indexOf(t) !== -1; }); });
		var panel = el("div", { class: "fpanel" },
			el("div", { class: "flabel" }, "Type"),
			el("div", { class: "frow" }, used.length ? used.map(function (t) {
				var on = f.types.indexOf(t) !== -1;
				return toggle(TYPE_LABELS[t], on, function () { if (on) f.types.splice(f.types.indexOf(t), 1); else f.types.push(t); });
			}) : el("span", { class: "small muted" }, "No recipe has a Type yet: add it on the Recipes tab.")),
			el("div", { class: "flabel" }, "Time"),
			el("div", { class: "frow seg" }, TIMES.map(function (m) {
				return toggle(m ? "\u2264 " + m + " min" : "Any time", f.maxMin === m, function () { f.maxMin = m; });
			})),
			opts.noPhoto ? el("div", { class: "frow" }, toggle("No photo yet", f.noPhoto, function () { f.noPhoto = !f.noPhoto; })) : null,
			n ? el("button", { type: "button", class: "linkbtn", onclick: function () { f.types = []; f.maxMin = 0; f.noPhoto = false; draw(); onChange(); } }, "Clear filters") : null);
		wrap.appendChild(panel);
	};
	draw();
	return wrap;
}

/** A box for a dinner that isn't a recipe: the quick ones, or type anything. */
function otherDinner(quick, onPick) {
	var input = el("input", { class: "field", type: "text", maxlength: "60", placeholder: "Type anything, e.g. Burgers", "aria-label": "Something else", enterkeyhint: "done", autocomplete: "off" });
	var use = el("button", { type: "button", class: "btn primary usebtn" }, "Use");
	var go1 = function () { var t = input.value.replace(/\s+/g, " ").trim(); if (t) onPick(t, false); else input.focus(); };
	use.addEventListener("click", go1);
	input.addEventListener("keydown", function (e) { if (e.key === "Enter") go1(); });
	return el("div", { class: "stack", style: "gap:10px" },
		el("div", { class: "grid3" }, quick.map(function (n) { return el("button", { type: "button", onclick: function () { onPick(n, true); } }, n); })),
		el("div", { class: "typerow" }, input, use));
}

var toastTimer;
/** A line at the bottom for a moment. With undo (a function), an Undo button too, and it stays longer. */
function toast(text, undo) {
	var t = document.getElementById("toast");
	t.textContent = text;
	t.classList.toggle("withundo", Boolean(undo));
	if (undo) t.appendChild(el("button", { type: "button", class: "undo", onclick: function () { t.classList.add("hidden"); undo(); } }, "Undo"));
	t.classList.remove("hidden");
	clearTimeout(toastTimer);
	toastTimer = setTimeout(function () { t.classList.add("hidden"); }, undo ? 10000 : 2800);
}
/** What Undo does: send() asks the Sheet, then the week or plan on screen is shown again. */
function undoBy(send, msg) {
	return function () {
		var after = function (text) {
			changed();
			if (!sheetOpen && current.name === "plan") show();
			else if (!sheetOpen) showChange();
			toast(text);
		};
		send().then(function () { after(msg); }).catch(function (e) { after("It couldn't be undone: " + e.message); });
	};
}
/** Undo for a dinner taken off: events, as the Sheet returned them (none from an older script: no Undo). */
function undoClear(day, title, events) {
	return events && events.length ? undoBy(function () { return call("restoreDinner", { day: day, events: events }); }, title + " is back on") : null;
}
function loading(where) { where.textContent = ""; where.appendChild(el("div", { class: "loading" }, "Loading\u2026")); }
function showError(where, err, retry) {
	var setup = err && (err.code === "BAD_SECRET" || err.code === "NO_SETUP" || err.code === "BAD_RESPONSE");
	where.textContent = "";
	where.appendChild(el("div", { class: "error", role: "alert" },
		el("b", null, setup ? "This phone needs setting up" : "Something went wrong"),
		el("div", null, (err && err.message) || String(err)),
		setup ? el("button", { class: "btn", type: "button", onclick: function () { go("settings"); } }, "Open settings")
			: retry ? el("button", { class: "btn", type: "button", onclick: retry }, "Try again") : null));
}
var wide = window.matchMedia("(min-width: 1000px)");

/* ---------------- screens and moving between them ---------------- */
var main = document.getElementById("main");
var side = document.getElementById("side");
var current = { name: "week", args: {} };
var cache = { week: null, weekAt: 0, plan: null };

/*
 * The phone's Back button and the app's own work on the same list, the browser's history. Each
 * entry is { name, args, n }: n is how many of the app's screens come before it, so the app's Back
 * knows whether there is one. An open panel (openSheet) has an entry too, so the phone's Back
 * closes the panel and leaves the screen behind it alone.
 */
var sheetOpen = null; // the open panel: { drop() takes it off the screen, close() }
var sheetEntry = false; // the newest history entry is a panel's
var leavingSheet = null; // going back over a closed panel's entry: what to do once that's done
function hashFor(name, args) {
	var keys = Object.keys(args || {}).filter(function (k) { return args[k] !== "" && args[k] !== null && args[k] !== undefined; });
	return "#" + name + (keys.length ? "?" + keys.map(function (k) { return k + "=" + encodeURIComponent(args[k]); }).join("&") : "");
}
function depth() { try { return (history.state && history.state.n) || 0; } catch (e) { return 0; } }
function go(name, args, replace) {
	if (leavingSheet) { leavingSheet.push(function () { go(name, args, replace); }); return; }
	if (sheetOpen) sheetOpen.drop();
	current = { name: name, args: args || {} };
	var over = replace || sheetEntry; // a panel's entry is used for the screen it led to
	sheetEntry = false;
	try { history[over ? "replaceState" : "pushState"]({ name: name, args: current.args, n: depth() + (over ? 0 : 1) }, "", hashFor(name, args)); } catch (e) { /* ignore */ }
	show();
}

/** The app's own Back button: the previous screen, or This week. */
function back() {
	if (leavingSheet) { leavingSheet.push(back); return; }
	if (depth() > 0) history.back(); else go("week", {}, true);
}

/** The phone's Back button or gesture (and the app's, through back()). */
window.addEventListener("popstate", function (e) {
	if (leavingSheet) { // that was us, tidying up after a panel
		var then = leavingSheet;
		leavingSheet = null;
		then.forEach(function (fn) { fn(); });
		return;
	}
	if (sheetOpen) { sheetEntry = false; sheetOpen.drop(); return; }
	sheetEntry = false;
	current = e.state && e.state.name ? { name: e.state.name, args: e.state.args || {} } : parseHash(location.hash);
	show();
});

function renderNav() {
	var sections = [["week", "Week"], ["recipes", "Recipes"], ["shopping", "Shopping"], ["settings", "Settings"]];
	var section = current.name === "recipes" ? "recipes" : current.name === "shopping" ? "shopping" : "week";
	["tabs", "topnav"].forEach(function (id) {
		var n = document.getElementById(id);
		n.textContent = "";
		sections.forEach(function (s) {
			if (id === "tabs" && s[0] === "settings") return;
			n.appendChild(el("button", { type: "button", "aria-current": section === s[0] ? "page" : null, onclick: function () { go(s[0]); } },
				id === "tabs" ? icon(s[0]) : null, s[1]));
		});
	});
}

function show() {
	screenToken++;
	if (sheetOpen) sheetOpen.close();
	keepAwake(current.name === "recipe");
	renderNav();
	main.classList.toggle("plain", false);
	main.style.opacity = ""; // a save dims the screen while it works
	document.body.classList.remove("shopping");
	document.body.classList.toggle("withcog", current.name === "week" && !(Number(current.args.offset) < 0));
	var paper = document.getElementById("printsheet");
	if (paper) paper.remove();
	window.scrollTo(0, 0);
	var a = current.args;
	wideDrawn = wide.matches;
	// the Week screen draws the side list itself, from the same answer
	if (wide.matches && !(current.name === "week" && !(Number(a.offset) < 0) && getSettings().url)) renderSide();
	if (current.name === "recipe") return screenRecipe(a.id, a.day);
	if (current.name === "edit") return screenEdit(a.id, a.day);
	if (current.name === "swap") return screenSwap(a.day);
	if (current.name === "recipes") return screenRecipes();
	if (current.name === "shopping") return screenShopping();
	if (current.name === "plan") return screenPlan();
	if (current.name === "settings") return screenSettings();
	if (current.name === "setup") return screenSetupConfirm();
	if (!getSettings().url) return screenSettings(true);
	return screenWeek(Math.max(-26, Math.min(0, Math.round(Number(a.offset) || 0))));
}
// Printing lays the page out at paper width, which can cross the laptop/phone line: don't redraw
// then, or the page being printed is swapped for a half-drawn one (a blank printout).
var printing = false;
window.addEventListener("beforeprint", function () { printing = true; });
window.addEventListener("afterprint", function () {
	printing = false;
	if (wide.matches !== wideDrawn) relayout();
});
var wideDrawn = wide.matches;
wide.addEventListener("change", function () {
	if (printing || window.matchMedia("print").matches || wide.matches === wideDrawn) return;
	relayout();
});
/**
 * The window went from laptop width to phone width or back. Only the Week screen is laid out
 * differently; any other screen keeps what's on it (a recipe note being typed, a new photo, a
 * plan) and just gets the side list.
 */
function relayout() {
	if (current.name === "week" && !inTheMiddle()) { show(); return; }
	wideDrawn = wide.matches;
	if (wide.matches) renderSide();
}
/** Part-way through something on screen that a redraw would lose. */
function inTheMiddle() {
	var a = document.activeElement;
	return Boolean((a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) || ["edit", "plan", "swap", "settings", "setup"].indexOf(current.name) !== -1 ||
		document.querySelector(".overlay") || printing);
}

/*
 * A new day: "tonight", "this week" and "next week" move on at midnight (and every Friday). An
 * app left open overnight, or brought back from the background, starts again from the Sheet
 * rather than from yesterday's copies. Screens you could be part-way through (editing a recipe,
 * planning, typing) aren't redrawn under you: just the side list.
 */
var shownDay = londonToday();
function checkNewDay() {
	if (document.visibilityState === "hidden") return;
	var today = londonToday();
	if (today === shownDay) return;
	shownDay = today;
	cache.week = null;
	cache.plan = null;
	lastPrefetch = 0;
	if (inTheMiddle()) { if (wide.matches) renderSide(); return; }
	show();
}
document.addEventListener("visibilitychange", checkNewDay);
window.addEventListener("pageshow", checkNewDay);
window.addEventListener("focus", checkNewDay);
setInterval(checkNewDay, 60 * 1000);

/* ---------------- This week ---------------- */
var PLAN_FRESH_MS = 5 * 60 * 1000;

/**
 * Next week's plan options. The Week screen asks for them in the background (the Sheet takes
 * a few seconds to work them out), so Plan usually opens at once. Kept for 5 minutes, and
 * dropped whenever a dinner changes.
 */
function planReady() {
	// "next week" is a different week after Thursday night
	return Boolean(cache.plan) && Date.now() - cache.plan.at < PLAN_FRESH_MS && cache.plan.day === londonToday();
}
function loadPlan(prefetch) {
	if (planReady()) return cache.plan.promise;
	if (prefetch && !navigator.onLine) return null;
	var entry = { at: Date.now(), day: londonToday(), promise: call("planOptions", { exclude: [] }, { quiet: prefetch }) };
	entry.promise.catch(function () { if (cache.plan === entry) cache.plan = null; });
	cache.plan = entry;
	return entry.promise;
}

var WEEK_FRESH_MS = 2 * 60 * 1000;
function keepWeek(w, at) {
	cache.week = freshDays(w);
	cache.weekAt = at === undefined ? Date.now() : at || 0; // null: a copy of unknown age
	return cache.week;
}
function fetchWeek() {
	return call("week", { offset: 0 }).then(function (w) {
		storePut(storeKey("week", { offset: 0 }), w);
		return keepWeek(w);
	});
}
/**
 * This week, for the side list: the copy in memory or on the phone if it's still this week
 * (not last week's, after a Thursday night), else from the Sheet. With newer(w), a copy more
 * than a couple of minutes old is checked with the Sheet too, and newer runs if it changed.
 */
function loadWeek(force, newer) {
	if (!force && !(cache.week && stillCurrent("week", { offset: 0 }, cache.week))) {
		var e = keptEntry("week", { offset: 0 });
		if (e) keepWeek(e.data, e.at); else cache.week = null;
	}
	if (cache.week && !force) {
		if (newer && Date.now() - (cache.weekAt || 0) > WEEK_FRESH_MS) {
			var before = JSON.stringify(cache.week);
			fetchWeek().then(function (w) { if (JSON.stringify(w) !== before) newer(w); }).catch(function () { /* the copy stays */ });
		}
		return Promise.resolve(freshDays(cache.week));
	}
	return fetchWeek();
}

/** A night on the Week screen, with a × to take its dinner off (today or later, this week). */
function dayLine(d, w, compact) {
	var row = dayRow(d, w, compact);
	if (!d.dinner || d.isPast) return row;
	row.classList.add("hasx");
	return el("div", { class: "dayline" }, row,
		removeButton("Take " + d.dinner.title + " off " + d.dow + " " + d.num, function () { clearWeekDay(w, d); }));
}

function dayRow(d, w, compact) {
	var din = d.dinner;
	var cls = "day" + (d.isToday ? " today" : d.isPast ? " past" : "") + (!din ? " empty" : din.kind === "nocook" ? " nocook" : "") + (din && din.recipeId ? " hasrecipe" : "");
	var open = function () {
		if (din && din.recipeId) go("recipe", { id: din.recipeId, day: d.key });
		else if (!d.isPast) go("swap", { day: d.key });
	};
	var label = !din ? (d.isPast ? "\u2014" : "Nothing planned") : din.title;
	return el("button", { type: "button", class: cls + (d.isPast ? "" : " draggable"), "data-key": d.key, onclick: open, disabled: d.isPast && !(din && din.recipeId) ? true : null },
		el("div", { class: "when" }, el("b", null, d.dow), el("br"), d.num),
		el("div", { class: "what" },
			d.isToday ? el("div", { class: "eyebrow", style: "font-size:13px" }, "Tonight") : null,
			el("div", { class: "meal" }, label, din && din.kind === "other" ? el("span", { class: "small", style: "font-weight:400" }, " (no recipe)") : null),
			d.isToday && din && din.recipeId ? chips(din, false) : null),
		d.isToday && w.tonightPhoto && w.servedToday === d.key && !compact ? photo(w.tonightPhoto) : null,
		!d.isToday && !d.isPast ? el("span", { class: "hint" }, din && din.recipeId ? "" : "Choose") : null);
}

/**
 * A × that takes something off, in two taps: the first turns it into a red "Remove?", a second
 * within a few seconds does it (remove() returns a promise). Left alone, it goes back to ×.
 */
function removeButton(label, remove, text) {
	var b = el("button", { type: "button", class: "x" + (text ? " xtext" : ""), "aria-label": label }, text || "×");
	var armed = null;
	b.addEventListener("click", function (e) {
		e.stopPropagation();
		if (b.disabled) return;
		if (!armed) {
			b.textContent = "Remove?";
			b.classList.add("armed");
			armed = setTimeout(function () { armed = null; b.textContent = text || "×"; b.classList.remove("armed"); }, 4000);
			return;
		}
		clearTimeout(armed);
		b.disabled = true;
		b.textContent = "Removing\u2026";
		remove();
	});
	return b;
}

/** After a change to this week: draws the week again, or a recipe (it may be that night's). Any other screen keeps what's on it and gets the side list. */
function showChange() {
	if (current.name === "week" || current.name === "recipe") show();
	else if (wide.matches) renderSide();
}

/** Week screen: takes a night's dinner off (today or later), shown at once, then saved. */
function clearWeekDay(w, d) {
	var title = d.dinner.title;
	var was = d.dinner;
	d.dinner = null;
	if (d.isToday) w.tonightPhoto = null;
	var redraw = function () { keepWeek(w); storePut(storeKey("week", { offset: 0 }), w); showChange(); };
	redraw();
	return call("clearDinner", { day: d.key, expect: expectOf(was) }).then(function (res) {
		// the week shown while it saved may have been fetched before the change: show it again
		changed();
		redraw();
		toast(title + " taken off " + d.dow + " " + d.num + ": the night is free", undoClear(d.key, title, res.events));
	}).catch(function (e) {
		d.dinner = was;
		changed();
		showChange();
		toast(whyNot("It wasn't removed: ", e));
	});
}

/* ---------------- drag a night onto another to swap them ----------------
 * Press and hold a row (or drag it with a mouse), move it onto another row and let go.
 * Rows need data-key and the class "draggable". A tap still opens the row as usual. */
var dragging = null; // the drag in progress, if any: { list, row, on, target, lift(), follow(), stop(swap) }
document.addEventListener("touchmove", function (e) { if (dragging && dragging.on) e.preventDefault(); }, { passive: false });
window.addEventListener("pointermove", function (e) {
	var d = dragging;
	if (!d) return;
	d.x = e.clientX; d.y = e.clientY;
	var moved = Math.abs(d.x - d.x0) + Math.abs(d.y - d.y0);
	if (!d.on) {
		if (d.mouse && moved > 6) d.lift();
		else if (!d.mouse && moved > 10) d.stop(false); // a scroll, not a hold
		return;
	}
	e.preventDefault();
	d.follow();
});
window.addEventListener("pointerup", function () { if (dragging) dragging.stop(true); });
window.addEventListener("pointercancel", function () { if (dragging) dragging.stop(false); });
window.addEventListener("keydown", function (e) { if (e.key === "Escape" && dragging) dragging.stop(false); });

function dragToSwap(list, onSwap) {
	var HOLD_MS = 350;
	var rowAt = function (x, y) {
		var hit = document.elementFromPoint(x, y);
		var row = hit && hit.closest && hit.closest(".draggable");
		return row && list.contains(row) ? row : null;
	};
	var stop = function (swap) {
		var d = dragging;
		if (!d || d.list !== list) return;
		clearTimeout(d.timer);
		cancelAnimationFrame(d.raf);
		if (d.ghost) d.ghost.remove();
		d.row.classList.remove("lifted");
		if (d.target) d.target.classList.remove("droptarget");
		document.body.classList.remove("dragging");
		dragging = null;
		if (d.on) {
			// the press that ended a drag isn't a tap
			var eat = function (e) { e.preventDefault(); e.stopPropagation(); };
			list.addEventListener("click", eat, true);
			setTimeout(function () { list.removeEventListener("click", eat, true); }, 400);
		}
		if (swap && d.on && d.target) onSwap(d.row.getAttribute("data-key"), d.target.getAttribute("data-key"));
	};
	var lift = function () {
		var d = dragging;
		if (!d || d.on) return;
		d.on = true;
		var r = d.row.getBoundingClientRect();
		d.offsetY = d.y - r.top;
		d.ghost = d.row.cloneNode(true);
		d.ghost.classList.add("dragghost");
		d.ghost.removeAttribute("id");
		d.ghost.setAttribute("aria-hidden", "true");
		d.ghost.style.left = r.left + "px";
		d.ghost.style.top = r.top + "px";
		d.ghost.style.width = r.width + "px";
		document.body.appendChild(d.ghost);
		d.row.classList.add("lifted");
		document.body.classList.add("dragging");
		if (navigator.vibrate) { try { navigator.vibrate(15); } catch (e) { /* no buzz */ } }
		// scroll when held near the top or bottom of the screen
		var edge = function () {
			if (!dragging || !dragging.on) return;
			var dy = d.y < 80 ? -8 : d.y > window.innerHeight - 110 ? 8 : 0;
			if (dy) { window.scrollBy(0, dy); follow(); }
			d.raf = requestAnimationFrame(edge);
		};
		d.raf = requestAnimationFrame(edge);
		follow();
	};
	var follow = function () {
		var d = dragging;
		d.ghost.style.top = (d.y - d.offsetY) + "px";
		var t = rowAt(d.x, d.y);
		if (t === d.row) t = null;
		if (t !== d.target) {
			if (d.target) d.target.classList.remove("droptarget");
			if (t) t.classList.add("droptarget");
			d.target = t;
		}
	};
	list.addEventListener("pointerdown", function (e) {
		if (dragging || (e.pointerType === "mouse" && e.button !== 0)) return;
		var row = e.target.closest(".draggable");
		if (!row || !list.contains(row)) return;
		var inner = e.target.closest("button, input, a");
		if (inner && inner !== row) return; // the × and Other… buttons inside a row
		dragging = { list: list, row: row, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, mouse: e.pointerType === "mouse", on: false, target: null, lift: lift, follow: follow, stop: stop };
		if (!dragging.mouse) dragging.timer = setTimeout(lift, HOLD_MS);
	});
	list.addEventListener("contextmenu", function (e) { if (dragging) e.preventDefault(); });
	return list;
}

/** Swaps two nights this week: shown at once, then saved to the calendar. */
function swapWeekDays(w, keyA, keyB) {
	var a = w.days.filter(function (d) { return d.key === keyA; })[0];
	var b = w.days.filter(function (d) { return d.key === keyB; })[0];
	if (!a || !b || a.isPast || b.isPast || (!a.dinner && !b.dinner)) return;
	var name = function (d) { return d.dow + " " + d.num; };
	var wasA = expectOf(a.dinner), wasB = expectOf(b.dinner);
	var t = a.dinner; a.dinner = b.dinner; b.dinner = t;
	if (a.isToday || b.isToday) w.tonightPhoto = null; // tonight's photo was the other dinner's
	var redraw = function () { keepWeek(w); storePut(storeKey("week", { offset: 0 }), w); showChange(); };
	redraw();
	swapQueued(keyA, keyB, wasA, wasB).then(function () {
		changed();
		redraw();
		toast("Swapped " + name(a) + " and " + name(b), undoBy(function () { return swapQueued(keyA, keyB, wasB, wasA); }, "Swapped back"));
	}).catch(function (e) {
		changed();
		showChange();
		toast(whyNot("The swap wasn't saved: ", e));
	});
}

/** Under a day: what's being baked that day (its own small row: tap for the recipe). Not draggable: bakes stay on their day. */
function bakeRows(d) {
	return (d.bakes || []).map(function (b) {
		return el("button", { type: "button", class: "bakerow" + (d.isPast ? " past" : ""), onclick: function () { go("recipe", { id: b.recipeId, day: d.key }); } },
			icon("bake"), el("span", { class: "small muted" }, "Baking"), el("b", null, b.title));
	});
}

function weekList(w, compact, past) {
	var days = el("div", { class: "days" + (past ? " pastweek" : "") }, w.days.map(function (d) { return [past ? dayRow(d, w, compact) : dayLine(d, w, compact), bakeRows(d)]; }),
		past ? null : el("button", { type: "button", class: "next", onclick: function () { go("plan"); } },
			el("span", { class: "row", style: "width:100%" },
				el("span", { class: "stack", style: "gap:2px" },
					el("b", null, w.nextWeek.planned >= 7 ? "Next week is planned" : w.nextWeek.planned ? "Next week: " + w.nextWeek.planned + " of 7 nights planned" : "Next week isn't planned yet"),
					el("span", { class: "small muted" }, w.nextWeek.range)),
				el("span", { class: "planbtn" }, w.nextWeek.planned >= 7 ? "See it" : "Plan"))));
	return past ? days : dragToSwap(days, function (a, b) { swapWeekDays(w, a, b); });
}

/** "Last week", "3 weeks ago"... and buttons to step back and forward through earlier weeks. */
function pastWeekNav(offset) {
	return el("div", { class: "weeknav" },
		el("button", { type: "button", class: "linkbtn", onclick: function () { go("week", { offset: offset - 1 }, true); } }, "\u2039 Week before"),
		el("button", { type: "button", class: "linkbtn", onclick: function () { go("week", offset + 1 < 0 ? { offset: offset + 1 } : {}, true); } },
			offset + 1 < 0 ? "Week after \u203a" : "This week \u203a"));
}

/** An earlier week's dinners, to look back at what you had and open its recipes. */
function screenPastWeek(offset) {
	loading(main);
	quick("week", { offset: offset }, function (w) {
		freshDays(w);
		if (current.name !== "week") return;
		main.textContent = "";
		add(main, [
			el("div", { class: "stack", style: "gap:4px" },
				el("div", { class: "eyebrow" }, offset === -1 ? "Last week" : -offset + " weeks ago"),
				el("div", { class: "row", style: "align-items:baseline" }, el("h1", null, "Dinners"), el("span", { class: "small muted" }, w.range))),
			pastWeekNav(offset),
			weekList(w, false, true)
		]);
	}, function (e) { showError(main, e, function () { screenPastWeek(offset); }); });
}

function screenWeek(offset) {
	if (offset < 0) return screenPastWeek(offset);
	loading(main);
	var token = screenToken;
	quick("week", { offset: 0 }, function (w, fresh, at) {
		keepWeek(w, at);
		if (current.name !== "week") return;
		if (wide.matches) {
			drawSide(w);
			var t = w.days.filter(function (d) { return d.isToday; })[0];
			if (t && t.dinner && t.dinner.recipeId) return screenRecipe(t.dinner.recipeId, t.key, true);
			main.textContent = "";
			main.appendChild(el("div", { class: "stack" }, el("h1", null, "Pick a day"), el("p", { class: "muted" }, "Choose a dinner on the left to see its recipe.")));
			return;
		}
		main.textContent = "";
		add(main, [
			el("div", { class: "stack", style: "gap:4px" },
				el("div", { class: "eyebrow" }, "This week"),
				el("div", { class: "row", style: "align-items:baseline" }, el("h1", null, "Dinners"), el("span", { class: "small muted" }, w.range)),
				el("button", { type: "button", class: "linkbtn", onclick: function () { go("week", { offset: -1 }); } }, "\u2039 Last week")),
			el("button", { type: "button", class: "cog", "aria-label": "Settings", onclick: function () { go("settings"); }, html: ICONS.cog }),
			weekList(w, false)
		]);
	}, function (e) { showError(main, e, screenWeek); }).then(function () {
		// once the Sheet has answered: get next week's plan and the likely next screens ready
		if (token !== screenToken || !cache.week) return;
		var pre = loadPlan(true);
		if (pre) pre.catch(function () { /* Plan will ask again and show the error there */ });
		prefetch(cache.week);
	});
}

var sideToken = 0; // a late answer doesn't draw over a newer side list
function drawSide(w) {
	sideToken++;
	side.textContent = "";
	add(side, [el("div", { class: "row sidehead" }, el("span", null, "This week \u00b7 " + w.range),
		el("button", { type: "button", class: "linkbtn", onclick: function () { go("week", { offset: -1 }); } }, "\u2039 Last week")), weekList(w, true)]);
}
function renderSide() {
	var token = ++sideToken;
	var draw = function (w) { if (token === sideToken) { drawSide(w); token = sideToken; } };
	loadWeek(false, function (w) { if (wide.matches) draw(w); })
		.then(draw)
		.catch(function () { if (token === sideToken) side.textContent = ""; });
}

/* ---------------- a recipe ---------------- */
function screenRecipe(id, dayKey, inWeek) {
	loading(main);
	quick("recipe", { id: id, day: dayKey || null }, function (r) {
		var baking = Boolean(r.isBaking); // made as written, beside a dinner
		var servings = r.household;
		var ingList = el("div", { class: "ings" });
		var count = el("div", { class: "count" });
		var note = el("div", { class: "small muted" });
		var heading = el("div", { style: "font-weight:700" });
		var draw = function () {
			count.textContent = servings;
			heading.textContent = (baking ? "Makes " : "Cooking for ") + servings;
			note.textContent = baking ? (servings === r.household ? "As the recipe says" : "Just for now \u00b7 the recipe makes " + r.household)
				: servings === r.household ? "Same as the fridge" : "Just for now \u00b7 the fridge still shows " + r.household;
			ingList.textContent = "";
			r.ingredients.forEach(function (i) {
				var s = FridgeScale.scaleIngredient(i, r.servings, servings);
				ingList.appendChild(el("div", { class: "ing" }, el("div", { class: "amt" }, s.amount), el("div", null, s.item, s.prep ? el("span", { class: "prep" }, ", " + s.prep) : null)));
			});
		};
		draw();
		var day = r.day;
		if (day) day.isToday = day.key === londonToday();
		// the calendar now has something else on that day (changed on another phone, or in Google Calendar)
		var moved = baking ? Boolean(day) && r.dayBaking === false : day && r.dayDinner !== undefined && !(r.dayDinner && r.dayDinner.recipeId === r.id);
		var dayLabel = day ? (baking ? (day.isToday ? "Baking today" : "Baking \u00b7 " + day.label) : day.isToday ? "Tonight" : day.label) : "";
		var whenText = moved ? "" : dayLabel;
		main.textContent = "";
		add(main, [
			!inWeek ? el("button", { type: "button", class: "back", onclick: back }, icon("back"), "Back") : null,
			whenText ? el("div", { class: "eyebrow" }, whenText) : null,
			moved && baking ? el("div", { class: "notice", role: "alert" }, el("b", null, r.title + " isn't on " + (day.isToday ? "today" : day.label) + " any more.")) : null,
			moved && !baking ? el("div", { class: "notice", role: "alert" },
				el("b", null, r.dayDinner ? (day.isToday ? "Tonight's" : day.label + "'s") + " dinner is now " + r.dayDinner.title + "." : "Nothing is planned for " + (day.isToday ? "tonight" : day.label) + " now."),
				el("div", null, "This recipe isn't on that day any more."),
				r.dayDinner && r.dayDinner.recipeId ? el("button", { type: "button", class: "btn primary", onclick: function () { go("recipe", { id: r.dayDinner.recipeId, day: day.key }, true); } }, "Open " + r.dayDinner.title) : null) : null,
			(r.warnings || []).length ? el("div", { class: "notice", role: "alert" }, el("b", null, "Check the Sheet: "), r.warnings.join(" ")) : null,
			el("div", { class: "rhead" },
				el("div", { class: "words" }, el("h1", null, r.title), chips(r, true)),
				r.photo ? photo(r.photo) : null),
			el("section", { class: "servings", "aria-label": "Servings" },
				el("div", { class: "stack", style: "gap:2px" }, heading, note),
				el("div", { style: "display:flex;align-items:center;gap:10px" },
					el("button", { type: "button", class: "round", "aria-label": "One fewer", onclick: function () { if (servings > 1) { servings--; draw(); } } }, "\u2212"),
					count,
					el("button", { type: "button", class: "round dark", "aria-label": "One more", onclick: function () { if (servings < 20) { servings++; draw(); } } }, "+"))),
			el("div", { class: "two" },
				el("section", { class: "stack" }, el("h2", null, "Ingredients"), ingList),
				el("section", { class: "stack method" }, el("h2", null, "Method"),
					el("ol", { class: "method" }, r.method.map(function (step, n) {
						return el("li", null, el("span", { class: "n" }, n + 1), el("span", null, step));
					})))),
			r.notes || r.lastHad ? el("section", { class: "notes" },
				el("h2", { style: "color:var(--accenttext)" }, "Notes"),
				r.notes ? el("div", null, r.notes) : null,
				r.lastHad ? el("div", { class: "small muted" }, r.lastHad) : null) : null,
			el("div", { class: "stack" },
				el("button", { type: "button", class: "btn", onclick: function () { go("edit", { id: r.id, day: day ? day.key : "" }); } }, icon("edit"), "Edit time, notes or photo"),
				el("button", { type: "button", class: "btn", onclick: function () { window.print(); } }, icon("print"), "Print"),
				baking ? bakeDaysList(r) : null,
				baking ? el("button", { type: "button", class: "btn" + (r.bakeDays && r.bakeDays.length ? "" : " primary"), onclick: function () { bakeOnDay(r); } }, icon("bake"), "Bake on a day")
					: el("button", { type: "button", class: "btn", onclick: function () { addToNight(r); } }, icon("plus"), "Put on a night"),
				!baking && day && !moved && day.key >= londonToday() ? el("button", { type: "button", class: "btn primary", onclick: function () { go("swap", { day: day.key }); } }, icon("swap"), "Change " + day.label + "'s dinner") : null)
		]);
	}, function (e) { showError(main, e, function () { screenRecipe(id, dayKey, inWeek); }); });
}

/** "hoisin udon" -> "Hoisin Udon"; words with capitals of their own (BBQ) stay as they are. */
function titleCase(s) {
	var small = ["a", "an", "and", "or", "the", "with", "of", "in", "on", "for", "to", "from", "n"];
	return String(s || "").trim().split(/\s+/).map(function (w, i) {
		if (/[A-Z]/.test(w)) return w;
		if (i > 0 && small.indexOf(w) !== -1) return w;
		return w.split("-").map(function (p) { return p.charAt(0).toUpperCase() + p.slice(1); }).join("-");
	}).join(" ");
}

/** From a recipe: put it on a night this week or next, under the name you choose for the calendar. */
function addToNight(r) {
	var seen = {};
	var names = [r.title].concat(r.aliases || []).map(titleCase).filter(function (n) {
		var k = n.toLowerCase();
		if (!n || seen[k]) return false;
		seen[k] = true;
		return true;
	});
	var name = names[0]; // the recipe's title, to start with (an alias can be picked instead)
	openSheet("Put " + r.title + " on a night", function (close) {
		var nameRow = el("div", { class: "frow" });
		var drawNames = function () {
			nameRow.textContent = "";
			names.forEach(function (n) {
				nameRow.appendChild(el("button", { type: "button", class: "toggle sec", "aria-pressed": String(n === name), onclick: function () { name = n; drawNames(); } }, n));
			});
		};
		drawNames();
		var nightsEl = el("div", { class: "stack", style: "gap:10px" }, el("div", { class: "small muted" }, "Loading the nights\u2026"));
		var pick = function (d) {
			close();
			call("setDinner", { day: d.key, choice: { recipeId: r.id, name: name }, expect: expectOf(d.dinner) }).then(function () {
				changed();
				toast(name + " on " + d.dow + " " + d.num + (d.dinner ? " (instead of " + d.dinner.title + ")" : ""));
			}).catch(function (e) { toast(whyNot("It wasn't saved: ", e)); });
		};
		var weekOf = function (w, label) {
			freshDays(w);
			var days = w.days.filter(function (d) { return !d.isPast; });
			if (!days.length) return null;
			return el("section", { class: "stack", style: "gap:6px" },
				el("h2", null, label + " \u00b7 " + w.range),
				el("div", { class: "nightpick" }, days.map(function (d) {
					var mine = d.dinner && d.dinner.recipeId === r.id;
					return el("button", { type: "button", class: mine ? "on" : "", disabled: mine ? true : null, onclick: function () { pick(d); } },
						el("b", null, d.dow + " " + d.num),
						el("span", { class: "small " + (d.dinner ? "" : "muted") }, mine ? "Already this" : d.dinner ? "instead of " + d.dinner.title : "Free"));
				})));
		};
		Promise.all([call("week", { offset: 0 }), call("week", { offset: 1 })]).then(function (ws) {
			nightsEl.textContent = "";
			add(nightsEl, [weekOf(ws[0], "This week"), weekOf(ws[1], "Next week")]);
		}).catch(function (e) {
			nightsEl.textContent = "";
			nightsEl.appendChild(el("div", { class: "error" }, "Couldn't load the nights: " + e.message));
		});
		return el("div", { class: "stack", style: "gap:14px" },
			names.length > 1 ? el("div", { class: "stack", style: "gap:6px" }, el("div", { class: "flabel" }, "Name in the calendar"), nameRow) : null,
			el("div", { class: "flabel" }, "Which night?"),
			nightsEl);
	});
}

/* ---------------- baking ----------------
 * A baking recipe (Type "Baking" in the Sheet) is never a dinner: it goes on a day beside the
 * dinner, as its own calendar entry, and its ingredients go on that week's shopping list. */
function bakeSaved(r, msg, undo) {
	changed();
	storeForget(["recipe:" + JSON.stringify({ id: r.id }).slice(0, -1)]);
	if (current.name === "recipe" && current.args.id === r.id) show();
	toast(msg, undo);
}
function takeOffBake(r, key, label) {
	return call("removeBake", { day: key, recipeId: r.id }).then(function () {
		bakeSaved(r, r.title + " taken off " + label, function () {
			call("addBake", { day: key, recipeId: r.id }).then(function () { bakeSaved(r, r.title + " is back on " + label); }).catch(function (e) { toast("It couldn't be undone: " + e.message); });
		});
	})
		.catch(function (e) { toast("It wasn't changed: " + e.message); });
}
/** On the recipe screen: the days from today it's planned for, each with Take off. */
function bakeDaysList(r) {
	if (!r.bakeDays || !r.bakeDays.length) return null;
	return el("div", { class: "stack bakedays", style: "gap:6px" },
		el("div", { class: "flabel" }, "Planned for"),
		r.bakeDays.map(function (b) {
			var off = el("button", { type: "button", class: "linkbtn" }, "Take off");
			off.addEventListener("click", function () { off.disabled = true; takeOffBake(r, b.key, b.label); });
			return el("div", { class: "row bakeday" }, el("b", null, b.label), off);
		}));
}
/** From a baking recipe: pick a day this week or next. The dinner that day stays as it is. */
function bakeOnDay(r) {
	openSheet("Bake " + r.title + " on a day", function (close) {
		var daysEl = el("div", { class: "stack", style: "gap:10px" }, el("div", { class: "small muted" }, "Loading the days\u2026"));
		var busy = false;
		var pick = function (d, on) {
			if (busy) return;
			busy = true;
			close();
			var label = d.dow + " " + d.num;
			if (on) { takeOffBake(r, d.key, label); return; }
			call("addBake", { day: d.key, recipeId: r.id }).then(function () { bakeSaved(r, r.title + " on " + label + (d.dinner ? ", with " + d.dinner.title : "")); })
				.catch(function (e) { toast("It wasn't saved: " + e.message); });
		};
		var weekOf = function (w, label) {
			freshDays(w);
			var days = w.days.filter(function (d) { return !d.isPast; });
			if (!days.length) return null;
			return el("section", { class: "stack", style: "gap:6px" },
				el("h2", null, label + " \u00b7 " + w.range),
				el("div", { class: "nightpick" }, days.map(function (d) {
					var on = (d.bakes || []).some(function (b) { return b.recipeId === r.id; });
					return el("button", { type: "button", class: on ? "on" : "", onclick: function () { pick(d, on); } },
						el("b", null, (d.isToday ? "Today" : d.dow) + " " + d.num),
						el("span", { class: "small " + (d.dinner ? "" : "muted") }, on ? "On this day \u00b7 tap to take off" : d.dinner ? "with " + d.dinner.title : "No dinner yet"));
				})));
		};
		Promise.all([call("week", { offset: 0 }), call("week", { offset: 1 })]).then(function (ws) {
			daysEl.textContent = "";
			add(daysEl, [weekOf(ws[0], "This week"), weekOf(ws[1], "Next week")]);
		}).catch(function (e) {
			daysEl.textContent = "";
			daysEl.appendChild(el("div", { class: "error" }, "Couldn't load the days: " + e.message));
		});
		return el("div", { class: "stack", style: "gap:14px" },
			el("div", { class: "small muted" }, "Its ingredients go on that week's shopping list, as the recipe says (not scaled)."),
			daysEl);
	});
}

/* ---------------- quick edit ---------------- */
function screenEdit(id, dayKey) {
	loading(main);
	var token = screenToken;
	call("recipe", { id: id }).then(function (r) {
		if (token !== screenToken) return; // moved to another screen while it loaded
		var minutes = r.minutes || 30;
		var newPhoto = null;
		var mins = el("input", { id: "mins", class: "field mins", type: "number", inputmode: "numeric", min: "1", max: "600", value: String(minutes) });
		var notes = el("textarea", { id: "notes", class: "field", rows: "5" });
		notes.value = r.notes || "";
		var pic = r.photo ? photo(r.photo, "Current photo") : el("div", { class: "nophoto" }, "No photo yet");
		var picWrap = el("div", null, pic);
		var step = function (n) { var v = Math.max(5, Math.round((Number(mins.value) || minutes) / 5) * 5 + n); mins.value = String(v); };
		var pick = function (capture) {
			var input = el("input", { type: "file", accept: "image/*", capture: capture ? "environment" : null, "aria-label": capture ? "Take a photo" : "Choose a photo" });
			input.addEventListener("change", function () {
				var f = input.files && input.files[0];
				if (!f) return;
				shrinkPhoto(f).then(function (dataUrl) {
					newPhoto = dataUrl;
					picWrap.textContent = "";
					picWrap.appendChild(el("img", { src: dataUrl, alt: "New photo" }));
				}).catch(function () { toast("That photo couldn't be read"); });
			});
			return input;
		};
		var save = el("button", { type: "button", class: "btn primary" }, "Save");
		save.addEventListener("click", function () {
			save.disabled = true;
			save.textContent = "Saving\u2026";
			call("saveEdit", { id: r.id, changes: { minutes: Number(mins.value), notes: notes.value, photo: newPhoto } }).then(function () {
				storeForget(["recipe:" + JSON.stringify({ id: r.id }).slice(0, -1), "recipes", "week"]);
				toast("Saved. The fridge updates within 15 minutes.");
				if (token !== screenToken) return;
				if (depth() > 0) back(); // to the recipe it was opened from
				else go("recipe", { id: r.id, day: dayKey || "" }, true);
			}).catch(function (e) {
				save.disabled = false;
				save.textContent = "Save";
				toast(e.message || "Couldn't save");
			});
		});
		main.textContent = "";
		add(main, [
			el("button", { type: "button", class: "back", onclick: back }, icon("back"), "Cancel"),
			el("h1", { style: "font-size:24px" }, r.title),
			el("section", { class: "card stack" },
				el("label", { class: "lab", for: "mins" }, "How long it really takes"),
				el("div", { style: "display:flex;align-items:center;gap:12px" },
					el("button", { type: "button", class: "round", "aria-label": "5 minutes less", onclick: function () { step(-5); } }, "\u2212"),
					mins,
					el("button", { type: "button", class: "round dark", "aria-label": "5 minutes more", onclick: function () { step(5); } }, "+"),
					el("span", { class: "muted" }, "minutes"))),
			el("section", { class: "card stack" }, el("label", { class: "lab", for: "notes" }, "Notes"), notes),
			el("section", { class: "card stack" },
				el("div", { class: "lab" }, "Photo"),
				el("div", { class: "photoedit" }, picWrap,
					el("div", { class: "stack", style: "flex:1;gap:8px" },
						el("div", { class: "btn filebtn", style: "min-height:44px;font-size:16px" }, "Take a photo", pick(true)),
						el("div", { class: "btn filebtn", style: "min-height:44px;font-size:16px;border-color:var(--line);font-weight:400" }, "Choose from phone", pick(false))))),
			save,
			el("p", { class: "small muted", style: "margin:0" }, "Ingredients and method are changed in the Dinner recipes Sheet, so the amounts stay in one place.")
		]);
	}).catch(function (e) { if (token === screenToken) showError(main, e, function () { screenEdit(id, dayKey); }); });
}

/** Phone photos are big: shrink to fit 640px and save as JPEG. */
function shrinkPhoto(file) {
	return new Promise(function (resolve, reject) {
		var img = new Image();
		var url = URL.createObjectURL(file);
		img.onload = function () {
			var s = Math.min(1, 640 / Math.max(img.naturalWidth, img.naturalHeight));
			var c = document.createElement("canvas");
			c.width = Math.round(img.naturalWidth * s);
			c.height = Math.round(img.naturalHeight * s);
			c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
			URL.revokeObjectURL(url);
			resolve(c.toDataURL("image/jpeg", 0.72));
		};
		img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("bad image")); };
		img.src = url;
	});
}

/* ---------------- swap a day ---------------- */
function screenSwap(dayKey) {
	loading(main);
	var token = screenToken;
	Promise.all([call("swapOptions", { day: dayKey }), call("recipes")]).then(function (res) {
		if (token !== screenToken) return; // moved to another screen while it loaded
		var o = res[0], all = res[1].recipes.filter(function (r) { return (r.types || []).indexOf("baking") === -1; }); // baking isn't a dinner
		var busy = false;
		var now = expectOf(o.now); // what's on the night, as this screen shows it
		// undo(answer), if given, makes the Undo button's function from the Sheet's answer
		var done = function (send, msg, undo) {
			if (busy) return; // a second tap while the first is saving
			busy = true;
			main.style.opacity = "0.6";
			send().then(function (res) {
				changed();
				if (token === screenToken) go("week", {}, true);
				toast(msg, undo ? undo(res) : null);
			}).catch(function (e) {
				busy = false;
				if (e.code === "CHANGED") changed();
				if (token === screenToken) {
					main.style.opacity = "";
					if (e.code === "CHANGED") show(); // with what's on the night now
				}
				toast(e.message || "Couldn't save");
			});
		};
		var put = function (r) { return function () { done(function () { return call("setDinner", { day: dayKey, choice: { recipeId: r.id }, expect: now }); }, r.title + " is on " + o.day.label); }; };
		var results = el("div", { class: "stack" });
		var search = el("input", { id: "find", class: "field", type: "search", placeholder: "A name or an ingredient, e.g. leek", autocomplete: "off" });
		search.addEventListener("input", function () {
			var q = search.value.trim();
			results.textContent = "";
			if (q.length < 2) return;
			var hits = byRank(findRecipes(all, q)).slice(0, 8);
			if (!hits.length) results.appendChild(el("div", { class: "small muted" }, "No recipe matches \u201c" + search.value.trim() + "\u201d"));
			hits.forEach(function (h) { results.appendChild(pickCard(h.r, [h.r.minutes ? h.r.minutes + " min" : "", h.note].filter(Boolean).join(" \u00b7 "), put(h.r))); });
		});
		var others = o.others.filter(function (x) { return !x.isPast; });
		var later = o.later || [];
		var nowTitle = o.now ? o.now.title : "";
		// a night to move to (empty) or swap with (taken)
		var nightBtn = function (x) {
			var msg = !o.now ? x.title + " moved to " + o.day.label : x.title ? "Swapped " + o.day.label + " and " + x.label : nowTitle + " moved to " + x.label;
			return el("button", { type: "button", disabled: !o.now && !x.title ? true : null, onclick: function () { done(function () { return swapQueued(dayKey, x.key, now, expectOf(x)); }, msg, function () { return undoBy(function () { return swapQueued(dayKey, x.key, expectOf(x), now); }, "Put back as it was"); }); } },
				el("b", null, x.label), el("span", { class: x.title ? "" : "muted" }, x.title || (o.now ? "Free \u00b7 move it here" : "Nothing planned")));
		};
		// not having it tonight: push the week back a night, or take it off
		var notTonight = null;
		if (o.now && !o.day.isPast) {
			var push = o.push || {};
			var pushBtn = el("button", { type: "button", class: "btn primary", disabled: push.error ? true : null,
				onclick: function () { done(function () { return call("pushBack", { day: dayKey, moves: (push.moves || []).map(function (m) { return { title: m.title, to: m.to }; }) }); }, "Pushed back a night: " + (push.moves || []).map(function (m) { return m.title + " on " + m.toLabel; }).join(", "),
					function (res) { return undoBy(function () { return call("undoPush", { moves: res.moves }); }, "Put back as it was"); }); } },
				icon("swap"), "Push back a day");
			var removeBtn = removeButton("Take " + nowTitle + " off " + o.day.label, function () {
				done(function () { return call("clearDinner", { day: dayKey, expect: now }); }, nowTitle + " taken off " + o.day.label + ": the night is free",
					function (res) { return undoClear(dayKey, nowTitle, res.events); });
			}, "Remove: leave the night free");
			notTonight = el("section", { class: "stack" }, el("h2", null, "Not having it?"),
				el("div", { class: "stack", style: "gap:8px" }, pushBtn,
					push.error ? el("div", { class: "small muted" }, push.error)
						: el("ul", { class: "pushlist small" }, (push.moves || []).map(function (m) { return el("li", null, el("b", null, m.title), " \u2192 " + m.toLabel); }))),
				removeBtn);
		}
		main.textContent = "";
		add(main, [
			el("button", { type: "button", class: "back", onclick: back }, icon("back"), "Cancel"),
			el("h1", { style: "font-size:24px" }, "Change " + o.day.label),
			el("div", { class: "muted" }, "Now: ", el("b", { style: "color:var(--text)" }, o.now ? o.now.title : "nothing planned")),
			notTonight,
			// moving to (or swapping with) another night is the most likely change, so it comes next
			others.length || later.length ? el("section", { class: "stack" }, el("h2", null, o.now ? "Move to another night" : "Bring another night's dinner here"),
				others.length ? el("div", { class: "list" }, others.map(nightBtn)) : null,
				later.length ? el("div", { class: "flabel", style: "margin-top:4px" }, later[0].label + " \u2013 " + later[later.length - 1].label) : null,
				later.length ? el("div", { class: "list" }, later.map(nightBtn)) : null) : null,
			o.suggestions.length ? el("section", { class: "stack" }, el("h2", null, "Suggestions"),
				o.suggestions.map(function (r) { return pickCard(r, (r.minutes ? r.minutes + " min \u00b7 " : "") + r.why, put(r)); })) : null,
			el("section", { class: "stack" }, el("label", { for: "find", class: "lab", style: "font-size:15px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)" }, "Or find a recipe"), search, results),
			el("section", { class: "stack" }, el("h2", null, "Something else"),
				otherDinner(o.noCooking || NO_COOKING, function (t, quick) {
					done(function () { return call("setDinner", { day: dayKey, choice: quick ? { noCooking: t } : { text: t }, expect: now }); }, t + " on " + o.day.label);
				})),
			el("p", { class: "small muted", style: "margin:0" }, "Your choice goes straight into the Dinners calendar and onto the fridge.")
		]);
	}).catch(function (e) { if (token === screenToken) showError(main, e, function () { screenSwap(dayKey); }); });
}

function pickCard(r, sub, onclick) {
	return el("button", { type: "button", class: "pick", onclick: onclick },
		r.photo ? photo(r.photo) : el("div", { class: "ph" }),
		el("div", { class: "stack", style: "gap:3px;flex:1;min-width:0" },
			el("div", { class: "t" }, r.title),
			el("div", { class: "small muted" }, r.marked ? el("b", { style: "color:var(--mark)" }, badgeText(" \u00b7 ")) : null, sub)));
}

/* ---------------- plan next week ---------------- */
/** "18:30" -> "6:30pm", "19:00" -> "7pm" */
function clockText(hhmm) {
	var p = String(hhmm).split(":").map(Number);
	var h = p[0] % 12 || 12;
	return h + (p[1] ? ":" + String(p[1]).padStart(2, "0") : "") + (p[0] < 12 ? "am" : "pm");
}
/** An evening event from the family calendar, for a night on Plan: "6:30pm Swimming", "4\u20136pm Football", "until 9pm Party" */
function eveningText(e) {
	var when = !e.start ? (e.end ? "until " + clockText(e.end) : "all evening")
		: e.start < "17:00" && e.end ? clockText(e.start).replace(/(am|pm)$/, e.start < "12:00" === e.end < "12:00" ? "" : "$1") + "\u2013" + clockText(e.end)
		: clockText(e.start);
	return when + " " + e.title;
}
var DRAFT_KEY = "dinners.plan.";
function loadDraft(weekStart) {
	try { return JSON.parse(localStorage.getItem(DRAFT_KEY + weekStart) || "null"); } catch (e) { return null; }
}
function saveDraft(weekStart, draft) {
	try {
		// drafts for weeks that are over go; one for the week just started stays (see unsavedPlan)
		var today = londonToday();
		Object.keys(localStorage).forEach(function (k) {
			if (k.indexOf(DRAFT_KEY) === 0 && k !== DRAFT_KEY + weekStart && !(addDaysKey(k.slice(DRAFT_KEY.length), 7) > today)) localStorage.removeItem(k);
		});
		if (draft) localStorage.setItem(DRAFT_KEY + weekStart, JSON.stringify(draft)); else localStorage.removeItem(DRAFT_KEY + weekStart);
	} catch (e) { /* private window: the plan just isn't kept */ }
}

/**
 * A plan picked but not saved before its week began (planned on Thursday night, still open after
 * midnight): { start, picks } for the nights still to come, so Plan can offer to save them.
 */
function unsavedPlan(nextStart) {
	var today = londonToday();
	var found = null;
	try {
		Object.keys(localStorage).forEach(function (k) {
			if (k.indexOf(DRAFT_KEY) !== 0) return;
			var start = k.slice(DRAFT_KEY.length);
			if (!(addDaysKey(start, 7) > today)) { localStorage.removeItem(k); return; } // that week is over
			if (start === nextStart || start > today) return;
			var d = loadDraft(start);
			var picks = {};
			Object.keys((d && d.picks) || {}).forEach(function (day) { if (day >= today) picks[day] = d.picks[day]; });
			if (Object.keys(picks).length) found = { start: start, picks: picks };
		});
	} catch (e) { /* none */ }
	return found;
}
function dropDraft(weekStart) { try { localStorage.removeItem(DRAFT_KEY + weekStart); } catch (e) { /* none kept */ } }

var planFilter = newFilter(); // kept while the app is open

/** Weighted picks from the plan pool (same steps as drawShortlist_ in App.gs). */
function drawPool(pool, size, share, skip) {
	var items = pool.filter(function (x) { return !skip[x.id]; });
	var take = function (list, key, n) {
		var out = [], left = list.slice();
		while (out.length < n && left.length) {
			var total = left.reduce(function (t, x) { return t + x[key]; }, 0);
			var pick = Math.random() * total;
			var i = 0;
			while (i < left.length - 1 && pick >= left[i][key]) { pick -= left[i][key]; i++; }
			out.push(left.splice(i, 1)[0]);
		}
		return out;
	};
	var favs = take(items, "fw", Math.round(size * share / 100));
	var rest = items.filter(function (x) { return favs.indexOf(x) === -1; });
	var surprises = take(rest, "sw", size - favs.length);
	var card = function (kind) { return function (x) { var c = Object.assign({}, x, { kind: kind }); if (kind === "surprise") c.why = x.whySurprise; delete c.fw; delete c.sw; delete c.whySurprise; return c; }; };
	return favs.map(card("favourite")).concat(surprises.map(card("surprise")));
}

function screenPlan() {
	var ready = planReady();
	loading(main);
	var token = screenToken;
	if (!ready) main.querySelector(".loading").textContent = "Finding suggestions…";
	busyTrack(loadPlan(false)).then(function (o) {
		if (token !== screenToken) return; // moved to another screen while it loaded
		if (!o.pool) throw new Error("The Sheet's script needs updating: paste the new App.gs and deploy a new version.");
		var start = o.week.start;
		var draft = loadDraft(start) || {};
		var picks = draft.picks || {}; // day key -> { id, title, marked, minutes } or { text: "Burgers" }
		var f = planFilter;
		var pool = o.pool.map(function (x) { x.hasPhoto = Boolean(x.photo || x.sheetPhoto); return x; });
		var fits = function () { return pool.filter(function (x) { return matchFilter(x, f); }); };
		var shown = draft.shown && draft.shown.length ? draft.shown : drawPool(fits(), o.size, o.share, {});
		// a kept draft can be days old: drop suggestions that can't be suggested now (had since,
		// planned, or gone from the Sheet), refresh the rest, and top up from the pool
		var inPool = {};
		pool.forEach(function (x) { inPool[x.id] = x; });
		var pickedIds = {};
		Object.keys(picks).forEach(function (k) { if (picks[k].id) pickedIds[picks[k].id] = true; });
		var before = shown.length;
		shown = shown.filter(function (r) { return inPool[r.id] || pickedIds[r.id]; }).map(function (r) {
			var x = inPool[r.id];
			return x ? Object.assign({}, r, { title: x.title, minutes: x.minutes, marked: x.marked, types: x.types, photo: x.photo, sheetPhoto: x.sheetPhoto, hasPhoto: x.hasPhoto }) : r;
		});
		if (shown.length < before) {
			var skipShown = {};
			shown.forEach(function (r) { skipShown[r.id] = true; });
			shown = shown.concat(drawPool(fits(), before - shown.length, o.share, skipShown));
		}
		var photos = {}; // id -> data URL, for photos kept in the Sheet
		// nights that already have a dinner in the calendar can't be picked over
		o.days.forEach(function (d) { if (d.dinner) delete picks[d.key]; });
		var keep = function () { saveDraft(start, { picks: picks, shown: shown }); };
		// drag a night onto another to swap them; dinners already in the calendar move there too
		var flipPicks = function (from) {
			return function (keyA, keyB) {
				var p = from[keyA]; if (from[keyB]) from[keyA] = from[keyB]; else delete from[keyA];
				if (p) from[keyB] = p; else delete from[keyB];
			};
		};
		var swapNights = function (keyA, keyB, undoing) {
			var a = o.days.filter(function (d) { return d.key === keyA; })[0];
			var b = o.days.filter(function (d) { return d.key === keyB; })[0];
			if (!a || !b || (!a.dinner && !b.dinner && !picks[keyA] && !picks[keyB])) return;
			var wasA = expectOf(a.dinner), wasB = expectOf(b.dinner);
			var saved = Boolean(wasA || wasB); // dinners in the calendar move there too
			var t = a.dinner; a.dinner = b.dinner; b.dinner = t;
			flipPicks(picks)(keyA, keyB);
			keep(); draw();
			var both = a.dayName + " and " + b.dayName;
			var undo = undoing ? null : function () {
				if (token === screenToken) { swapNights(keyA, keyB, true); return; } // still on this plan
				var d = loadDraft(start);
				if (d && d.picks) { flipPicks(d.picks)(keyA, keyB); saveDraft(start, d); }
				undoBy(function () { return saved ? swapQueued(keyA, keyB, wasB, wasA) : Promise.resolve(); }, "Swapped back")();
			};
			var said = undoing ? "Swapped back" : "Swapped " + both;
			if (!saved) { toast(said, undo); return; }
			swapQueued(keyA, keyB, wasA, wasB).then(function () {
				changed();
				toast(said + (undoing ? "" : " (in the calendar too)"), undo);
			}).catch(function (e) {
				// the calendar is as it was: show it again from there (the picks stay as moved)
				changed();
				toast(whyNot("The swap wasn't saved: ", e));
				if (token === screenToken) show();
			});
		};

		var nights = el("div", { class: "list nights" });
		dragToSwap(nights, function (a, b) { swapNights(a, b); });
		var cards = el("div", { class: "scards" });
		var count = el("span", { class: "small muted" });
		var saveBtn = el("button", { type: "button", class: "btn primary" }, "Save the week");
		var moreBtn = el("button", { type: "button", class: "btn" }, "Show more suggestions");

		var pickedDay = function (id) {
			for (var k in picks) if (picks[k].id === id) return k;
			return null;
		};
		var dayOf = function (key) { return o.days.filter(function (d) { return d.key === key; })[0]; };
		/* A night's name. One with a recipe (picked, or saved in the calendar) opens it: tap the
		 * name, and Back comes back to the plan as it was. Dragging a night still works from it
		 * (the tap at the end of a drag is ignored). A picked night isn't in the calendar yet, so
		 * its recipe opens on its own rather than "for that night". */
		var nightName = function (d, p) {
			var text = d.dinner ? d.dinner.title : p ? p.title || p.text : "Pick from below";
			var id = d.dinner ? d.dinner.recipeId : p ? p.id : null;
			if (!id) return el("span", { class: "nt" }, text);
			var open = function () { keep(); go("recipe", d.dinner ? { id: id, day: d.key } : { id: id }); };
			var name = el("span", { class: "nt ntlink", role: "link", tabindex: "0", "aria-label": "Open " + text }, text);
			name.addEventListener("click", open);
			name.addEventListener("keydown", function (e) { if (e.key === "Enter") open(); });
			return name;
		};
		/* A saved dinner (a recipe or something typed) can come off the calendar, leaving the night
		 * free to pick again. Two taps: × asks "Remove?", a second tap within a few seconds removes. */
		var takeOffBtn = function (d) {
			return removeButton("Take " + d.dinner.title + " off " + d.dayName, function () {
				var title = d.dinner.title;
				return call("clearDinner", { day: d.key, expect: expectOf(d.dinner) }).then(function (res) {
					changed();
					d.dinner = null;
					toast(title + " taken off " + d.dayName + ": the night is free", undoClear(d.key, title, res.events));
					if (token === screenToken) draw();
				}).catch(function (e) {
					toast(whyNot("It wasn't removed: ", e));
					if (e.code === "CHANGED") changed();
					if (token === screenToken) { if (e.code === "CHANGED") { keep(); show(); } else draw(); }
				});
			});
		};
		var draw = function () {
			var planned = 0;
			nights.textContent = "";
			o.days.forEach(function (d) {
				var p = picks[d.key];
				if (d.dinner || p) planned++;
				nights.appendChild(el("div", { class: "night draggable" + (d.dinner ? " fixed" : p ? " picked" : " free"), "data-key": d.key },
					el("b", { class: "nd" }, d.label),
					nightName(d, p),
					d.dinner ? el("span", { class: "small muted" }, "in calendar") : null,
					d.dinner ? takeOffBtn(d)
						: p ? el("button", { type: "button", class: "x", "aria-label": "Remove from " + d.dayName, onclick: function () { delete picks[d.key]; keep(); draw(); } }, "×")
						: el("button", { type: "button", class: "otherbtn", "aria-label": "Something else on " + d.dayName, onclick: function () { other(d); } }, "Other\u2026"),
					// what's on that evening (family calendar): its own line under the night
					(d.events || []).length ? el("div", { class: "nev" }, d.events.map(eveningText).join(" \u00b7 ")) : null));
			});
			count.textContent = planned + " of 7 nights planned";
			var newPicks = Object.keys(picks).length;
			saveBtn.disabled = newPicks === 0;
			saveBtn.textContent = newPicks ? "Save the week (" + newPicks + " new)" : "Save the week";
			cards.textContent = "";
			var list = shown.filter(function (r) { return pickedDay(r.id) || matchFilter(r, f); });
			if (!list.length) cards.appendChild(el("div", { class: "small muted" }, filterCount(f) || f.marked ? "No recipes fit these filters." : "No suggestions: everything was had recently."));
			list.forEach(function (r) {
				var on = pickedDay(r.id);
				var img = r.photo || photos[r.id];
				cards.appendChild(el("button", { type: "button", class: "scard" + (on ? " on" : ""), onclick: function () { popup(r); } },
					img ? photo(img) : r.sheetPhoto ? el("span", { class: "noimg" }) : null,
					el("span", { class: "sc" },
						el("span", { class: "t" }, r.title),
						on ? el("span", { class: "small onday" }, "✓ On " + dayOf(on).dayName)
							: el("span", { class: "small muted" }, r.marked ? el("b", { style: "color:var(--mark)" }, badgeText(" · ")) : null, (r.minutes ? r.minutes + " min · " : "") + (r.kind === "favourite" ? "favourite" : "random")))));
			});
		};
		// photos kept in the Sheet arrive one by one
		var fetchPhotos = function () {
			shown.filter(function (r) { return r.sheetPhoto && !r.photo && !photos[r.id]; }).forEach(function (r) {
				call("photo", { id: r.id }).then(function (res) { if (res.photo) { photos[r.id] = res.photo; draw(); } }).catch(function () { /* no photo */ });
			});
		};

		var other = function (d) {
			var ov = openSheet(d.dayName + ": something else", function (close) {
				return otherDinner(NO_COOKING, function (t) { picks[d.key] = { text: t }; keep(); draw(); close(); toast(t + " on " + d.dayName); });
			});
			var inp = ov.querySelector("input");
			if (inp && !("ontouchstart" in window)) inp.focus();
		};

		var popup = function (r) {
			var free = o.days.filter(function (d) { return !d.dinner && !picks[d.key]; });
			var on = pickedDay(r.id);
			var body = el("div", { class: "stack" }, el("div", { class: "loading" }, "Loading…"));
			openSheet(r.title, function (close) {
				return [body,
					el("div", { class: "stack", style: "gap:8px" },
						el("h2", null, on ? "On " + dayOf(on).dayName : "Put it on"),
						on ? el("button", { type: "button", class: "btn", onclick: function () { delete picks[on]; keep(); draw(); close(); } }, "Take it off " + dayOf(on).dayName)
							: free.length ? el("div", { class: "daygrid" }, free.map(function (d) {
								return el("button", { type: "button", onclick: function () { picks[d.key] = { id: r.id, title: r.title, marked: r.marked, minutes: r.minutes }; keep(); draw(); close(); toast(r.title + " on " + d.dayName); } }, d.label);
							})) : el("div", { class: "small muted" }, "Every night is planned. Remove one with × to make room.")),
					el("button", { type: "button", class: "btn", onclick: function () { keep(); go("recipe", { id: r.id }); } }, icon("open"), "Open the full recipe")];
			});
			call("recipe", { id: r.id }).then(function (full) {
				body.textContent = "";
				add(body, [
					el("div", { class: "rhead" },
						el("div", { class: "words" }, chips(full, true), el("div", { class: "small muted" }, full.lastHad)),
						full.photo ? photo(full.photo) : null),
					full.notes ? el("div", { class: "notes small" }, full.notes) : null,
					el("div", { class: "small" }, el("b", null, "Ingredients for " + full.household + ": "),
						full.ingredients.map(function (i) { var x = FridgeScale.scaleIngredient(i, full.servings, full.household); return (x.amount ? x.amount + " " : "") + x.item; }).join(" · "))
				]);
			}).catch(function (e) { body.textContent = e.message; });
		};

		var redraw = function (skipSeen) {
			var kept = shown.filter(function (r) { return pickedDay(r.id); });
			var skip = {};
			kept.forEach(function (r) { skip[r.id] = true; });
			if (skipSeen) shown.forEach(function (r) { skip[r.id] = true; });
			var fresh = drawPool(fits(), o.size, o.share, skip);
			if (skipSeen && !fresh.length) {
				toast("That's every recipe that fits. Showing the first ones again.");
				fresh = drawPool(fits(), o.size, o.share, kept.reduce(function (m, r) { m[r.id] = true; return m; }, {}));
			}
			shown = kept.concat(fresh);
			keep(); draw(); fetchPhotos();
		};
		moreBtn.addEventListener("click", function () { redraw(true); window.scrollTo(0, cards.offsetTop - 80); });
		var bar = filterBar(f, pool, { startOpen: true }, function () { redraw(false); });
		saveBtn.addEventListener("click", function () {
			var list = Object.keys(picks).map(function (k) { return picks[k].id ? { day: k, recipeId: picks[k].id } : { day: k, text: picks[k].text }; });
			saveBtn.disabled = true;
			saveBtn.textContent = "Saving…";
			call("savePlan", { picks: list }).then(function (res) {
				saveDraft(start, null);
				changed();
				var gone = res.skipped.filter(function (x) { return x.gone; }).length;
				var taken = res.skipped.length - gone;
				toast(res.saved.length + " dinner" + (res.saved.length === 1 ? "" : "s") + " saved" +
					(taken ? ". " + taken + " night" + (taken === 1 ? " was" : "s were") + " already taken" : "") +
					(gone ? ". " + gone + " recipe" + (gone === 1 ? " isn't" : "s aren't") + " in the Sheet any more, so " + (gone === 1 ? "its night was" : "their nights were") + " left empty" : ""));
				if (token === screenToken) go("plan", {}, true);
			}).catch(function (e) { toast(e.message); draw(); });
		});

		draw();
		fetchPhotos();
		// picked for the week that has just started, but never saved
		var lost = unsavedPlan(start);
		var lostNote = null;
		if (lost) {
			var lostDays = Object.keys(lost.picks).sort();
			var lostNames = lostDays.map(function (k) { return dayText(k).split(" ")[0] + " " + (lost.picks[k].title || lost.picks[k].text); });
			var saveLabel = "Save " + (lostDays.length === 1 ? "it" : "them");
			var saveLost = el("button", { type: "button", class: "btn primary" }, saveLabel);
			saveLost.addEventListener("click", function () {
				saveLost.disabled = true;
				saveLost.textContent = "Saving\u2026";
				var list = lostDays.map(function (k) { var p = lost.picks[k]; return p.id ? { day: k, recipeId: p.id } : { day: k, text: p.text }; });
				call("savePlan", { picks: list }).then(function (res) {
					dropDraft(lost.start);
					changed();
					toast(res.saved.length + " dinner" + (res.saved.length === 1 ? "" : "s") + " saved for this week" +
						(res.skipped.length ? ". " + res.skipped.length + " night" + (res.skipped.length === 1 ? " was" : "s were") + " already taken" : ""));
					if (token === screenToken) go("plan", {}, true);
				}).catch(function (e) { saveLost.disabled = false; saveLost.textContent = saveLabel; toast(e.message); });
			});
			lostNote = el("div", { class: "notice", role: "status" },
				el("b", null, "This week's plan wasn't saved."),
				el("div", null, "You picked these for " + dayText(lost.start) + " \u2013 " + dayText(lost.start, 6) + ": " + lostNames.join(", ") + "."),
				el("div", { class: "frow" }, saveLost,
					el("button", { type: "button", class: "btn", onclick: function () { dropDraft(lost.start); lostNote.remove(); } }, "Throw away")));
		}
		main.textContent = "";
		add(main, [
			el("button", { type: "button", class: "back", onclick: back }, icon("back"), "Back"),
			el("div", { class: "row", style: "align-items:baseline" }, el("h1", { style: "font-size:24px" }, "Plan " + o.week.range), null),
			lostNote,
			el("section", { class: "stack" }, el("div", { class: "row" }, el("h2", null, "The week"), count), nights,
				o.eveningsNote ? el("div", { class: "small muted" }, o.eveningsNote) : null),
			el("section", { class: "stack" },
				el("div", { class: "row" }, el("h2", null, "Suggestions"), el("span", { class: "small muted" }, "Tap one to see it")),
				bar,
				cards, moreBtn),
			el("div", { class: "stack savebar" }, saveBtn,
				el("div", { class: "small muted", style: "text-align:center" }, "Empty nights stay empty. Saving puts the dinners in the calendar, and on the fridge."))
		]);
	}).catch(function (e) { if (token === screenToken) showError(main, e, screenPlan); });
}

/* ---------------- all recipes ---------------- */
var listState = { filter: newFilter(), sort: "az", q: "" }; // kept while the app is open

function shortKey(k) {
	var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(k || "");
	return m ? Number(m[3]) + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1] : "";
}

function screenRecipes() {
	loading(main);
	quick("recipes", {}, function (res) {
		var f = listState.filter;
		var list = el("div", { class: "list" });
		var shown = el("span", { class: "small muted" });
		var search = el("input", { id: "rsearch", class: "field", type: "search", placeholder: "Search by name or ingredient", autocomplete: "off", value: listState.q });
		var sort = el("select", { class: "sortsel", "aria-label": "Sort" },
			el("option", { value: "az" }, "A\u2013Z"),
			el("option", { value: "most", disabled: res.counted ? null : "" }, "Most often"),
			el("option", { value: "least", disabled: res.counted ? null : "" }, "Least often"));
		if (!res.counted && listState.sort !== "az") listState.sort = "az";
		sort.value = listState.sort;
		var draw = function () {
			listState.q = search.value;
			var notes = {}; // why a recipe was found, when it isn't its title
			var ranks = {};
			var rows = findRecipes(res.recipes.filter(function (r) { return matchFilter(r, f); }), search.value).map(function (h) { notes[h.r.id] = h.note; ranks[h.r.id] = h.rank; return h.r; });
			var bySort = listState.sort;
			if (bySort !== "az") rows = rows.slice().sort(function (a, b) {
				var d = bySort === "most" ? b.count - a.count : a.count - b.count;
				return d || (bySort === "least" ? String(a.last || "").localeCompare(String(b.last || "")) : 0) || a.title.localeCompare(b.title);
			});
			if (search.value.trim()) rows = byRank(rows.map(function (r) { return { r: r, rank: ranks[r.id] }; })).map(function (h) { return h.r; });
			shown.textContent = rows.length === res.recipes.length ? res.recipes.length + " in the Sheet" : rows.length + " of " + res.recipes.length;
			list.textContent = "";
			if (!rows.length) list.appendChild(el("div", { class: "small muted", style: "padding:14px 0" }, "No recipes match."));
			rows.forEach(function (r) {
				var freq = bySort === "az" ? null : r.count ? r.count + "\u00d7 in 6 months \u00b7 last " + shortKey(r.last) : "Not had in 6 months";
				list.appendChild(el("button", { type: "button", onclick: function () { go("recipe", { id: r.id }); } },
					el("span", { class: "rt" },
						el("span", { style: "font-weight:700" }, r.title),
						freq ? el("span", { class: "small muted" }, freq) : null,
						notes[r.id] ? el("span", { class: "small muted" }, notes[r.id]) : null),
					el("span", { class: "small muted meta" },
						r.hasPhoto ? el("span", { class: "cam", title: "Has a photo", "aria-label": "Has a photo", role: "img", html: ICONS.camera }) : null,
						r.marked ? el("b", { style: "color:var(--mark)" }, badgeText("")) : null,
						r.minutes ? el("span", null, r.minutes + " min") : null)));
			});
		};
		search.addEventListener("input", draw);
		sort.addEventListener("change", function () { listState.sort = sort.value; draw(); });
		var bar = filterBar(f, res.recipes, { noPhoto: true, extra: sort, startOpen: true }, draw);
		draw();
		main.textContent = "";
		add(main, [
			el("div", { class: "row", style: "align-items:baseline" }, el("h1", null, "Recipes"), shown),
			el("label", { for: "rsearch", class: "hidden" }, "Search recipes"),
			search,
			bar,
			list
		]);
	}, function (e) { showError(main, e, screenRecipes); });
}

/**
 * A small panel up from the bottom of the screen: openSheet("Title", function (close) { return content; }).
 * The phone's Back, a laptop's Escape, the × and a tap outside all close it.
 */
function openSheet(title, body) {
	var overlay, me;
	var onKey = function (e) { if (e.key === "Escape") close(); };
	var drop = function () {
		overlay.remove();
		document.removeEventListener("keydown", onKey);
		if (sheetOpen === me) sheetOpen = null;
	};
	var close = function () {
		if (sheetOpen !== me) return;
		drop();
		// take its history entry away, unless a screen or another panel is opened straight after
		Promise.resolve().then(function () {
			if (!sheetEntry || sheetOpen || leavingSheet) return;
			sheetEntry = false;
			leavingSheet = [];
			history.back();
		});
	};
	me = { drop: drop, close: close };
	document.addEventListener("keydown", onKey);
	overlay = el("div", { class: "overlay", onclick: function (e) { if (e.target === overlay) close(); } },
		el("div", { class: "sheet", role: "dialog", "aria-modal": "true", "aria-label": title },
			el("div", { class: "row" }, el("h2", { style: "color:var(--text);font-size:20px;letter-spacing:0;text-transform:none" }, title),
				el("button", { type: "button", class: "x", "aria-label": "Close", onclick: close }, "\u00d7")),
			body(close)));
	if (sheetOpen) sheetOpen.drop();
	sheetOpen = me;
	document.body.appendChild(overlay);
	var enter = function () {
		if (sheetOpen !== me || sheetEntry) return;
		try { history.pushState({ name: current.name, args: current.args, n: depth() + 1, sheet: true }, "", location.href); sheetEntry = true; } catch (e) { /* Back leaves the screen, then */ }
	};
	if (leavingSheet) leavingSheet.push(enter); else enter();
	return overlay;
}

/* ---------------- keeping the screen on ----------------
 * While a recipe is open the phone doesn't dim or lock (if the browser can do that), until an hour
 * after the last touch, so one left open doesn't run the battery down. */
var AWAKE_MS = 60 * 60 * 1000;
var wakeLock = null, wakeAsking = false, wakeWanted = false, lastTouch = Date.now();
function keepAwake(on) {
	if (on !== undefined) { wakeWanted = on; if (on) lastTouch = Date.now(); }
	var should = wakeWanted && document.visibilityState !== "hidden" && Date.now() - lastTouch < AWAKE_MS;
	if (!should) {
		if (wakeLock) { var was = wakeLock; wakeLock = null; was.release().catch(function () { /* gone already */ }); }
		return;
	}
	if (wakeLock || wakeAsking || !("wakeLock" in navigator)) return;
	wakeAsking = true;
	navigator.wakeLock.request("screen").then(function (lock) {
		wakeAsking = false;
		wakeLock = lock;
		lock.addEventListener("release", function () { if (wakeLock === lock) wakeLock = null; }); // the phone took it back (another app opened)
		keepAwake(); // moved on while it was being asked for
	}).catch(function () { wakeAsking = false; }); // battery saver, say: the phone does as usual
}
document.addEventListener("visibilitychange", function () { keepAwake(); });
document.addEventListener("pointerdown", function () { lastTouch = Date.now(); if (wakeWanted && !wakeLock) keepAwake(); }, { capture: true, passive: true });
setInterval(function () { keepAwake(); }, 60 * 1000);

/* ---------------- finding a recipe ----------------
 * By its title, another name for it, or what's in it: "leek" finds everything with leeks, and
 * "chicken leek" what has both. Each result: { r, rank (0 title, 1 other name, 2 ingredients), note }. */
function findRecipes(list, text) {
	var q = FridgeShop.plain(text);
	if (!q) return list.map(function (r) { return { r: r, rank: 0, note: "" }; });
	var words = q.split(" ");
	// an ingredient has a word when one of its words starts with it, whichever is the plural
	var inItem = function (item, w) {
		if (w.length < 3) return false;
		var one = FridgeShop.itemKey(w);
		return FridgeShop.plain(item).split(" ").some(function (x) { return x.indexOf(w) === 0 || x.indexOf(one) === 0; });
	};
	var out = [];
	list.forEach(function (r) {
		var title = FridgeShop.plain(r.title);
		if (title.indexOf(q) !== -1) { out.push({ r: r, rank: 0, note: "" }); return; }
		var other = (r.aliases || []).filter(function (a) { return FridgeShop.plain(a).indexOf(q) !== -1; })[0];
		if (other) { out.push({ r: r, rank: 1, note: "Also called " + titleCase(other) }); return; }
		var names = [title].concat((r.aliases || []).map(FridgeShop.plain)).join(" ");
		var has = [];
		var all = (r.items || []).filter(function (i) { return words.every(function (w) { return inItem(i, w); }); });
		if (all.length) has = all.slice(0, 2);
		else {
			var ok = words.every(function (w) {
				if (names.indexOf(w) !== -1) return true;
				var hit = (r.items || []).filter(function (i) { return inItem(i, w); })[0];
				if (hit && has.indexOf(hit) === -1) has.push(hit);
				return Boolean(hit);
			});
			if (!ok) return;
		}
		out.push({ r: r, rank: has.length ? 2 : 0, note: has.length ? "Has " + has.map(function (h) { return h.toLowerCase(); }).join(", ") : "" });
	});
	return out;
}
/** Titles first, then other names, then ingredients; the list's own order within each. */
function byRank(found) {
	return found.map(function (x, i) { return { x: x, i: i }; }).sort(function (a, b) { return a.x.rank - b.x.rank || a.i - b.i; }).map(function (y) { return y.x; });
}

/* ---------------- shopping ---------------- */
/** "From 5 dinners with a recipe, for 5, and 1 bake." */
function fromText(s) {
	var bakes = (s.dinners || []).filter(function (x) { return x.bake; }).length;
	var dinners = (s.dinners || []).length - bakes;
	var parts = [];
	if (dinners) parts.push(dinners + " dinner" + (dinners === 1 ? "" : "s") + " with a recipe, for " + s.household);
	if (bakes) parts.push(bakes + " bake" + (bakes === 1 ? "" : "s"));
	return parts.length ? "From " + parts.join(", and ") + "." : "";
}
var shopOffset = 1; // which week the list is for: 1 = next week, 0 = this week
var shopOffsetChosen = false; // chosen with the week buttons since the app opened
var shopShownWeek = ""; // the first day of the week last shown, so it stays shown when it becomes "this week"
var shopRetry = null; // the open list's "try saving again"
window.addEventListener("online", function () { if (shopRetry) shopRetry(); });
// after a shop, the things not got stay on that week's list; the next few days, open that week
function rememberLeftovers(week, n) {
	try { if (n) localStorage.setItem("dinners.leftover", week); else localStorage.removeItem("dinners.leftover"); } catch (e) { /* just a convenience */ }
}
function leftoverWeek() { try { return localStorage.getItem("dinners.leftover") || ""; } catch (e) { return ""; } }
function shopModeWeek() { try { return localStorage.getItem("dinners.shopMode") || ""; } catch (e) { return ""; } }
function setShopMode(week) { try { if (week) localStorage.setItem("dinners.shopMode", week); else localStorage.removeItem("dinners.shopMode"); } catch (e) { /* this time only */ } }
var shopView = "all"; // "added": just the things added by hand, for a quick trip mid-week
try { if (localStorage.getItem("dinners.shopView") === "added") shopView = "added"; } catch (e) { /* default */ }

function screenShopping() {
	var today = londonToday();
	var hasStarted = function (start) { return Boolean(start) && start <= today && today < addDaysKey(start, 7); };
	// just back from the shop with things still to get: open that week (now "this week")
	if (!shopOffsetChosen && hasStarted(leftoverWeek())) shopOffset = 0;
	// the week you were looking at as "next week" has started since (a Friday): it's this week now
	if (shopOffset === 1 && hasStarted(shopShownWeek)) shopOffset = 0;
	// changes made here that the Sheet hadn't got yet (no signal): carried onto its fresh answer
	var before = keptEntry("shopping", { offset: shopOffset });
	var carried = before && before.data.pending && before.data.pending.length ? { week: before.data.week.start, pending: before.data.pending } : null;
	loading(main);
	document.body.classList.add("shopping");
	var touched = false; // once you've ticked or added something, a late answer from the Sheet doesn't redraw over it
	var storeAt = storeKey("shopping", { offset: shopOffset });
	var mine = null; // the list as changed on this phone
	var syncSheet = null; // saves the list to the Sheet if it differs from what the Sheet has
	quick("shopping", { offset: shopOffset }, function (s, fresh) {
		if (current.name !== "shopping" || (fresh && touched)) return;
		shopShownWeek = s.week.start;
		if (fresh && !s.pending && carried && carried.week === s.week.start) s.pending = carried.pending;
		// what the Sheet had (s.saved) plus the changes made here since (s.pending), in order
		var pending = (s.pending || []).slice();
		var base = s.saved.sig; // the Sheet's list these changes were made on
		var stateOf = function (saved) {
			var qtys = {};
			Object.keys(saved.qtys || {}).forEach(function (k) { qtys[FridgeShop.itemKey(k)] = saved.qtys[k]; });
			var gotQtys = {}; // how much was needed of each thing when it was bought
			Object.keys(saved.gotQtys || {}).forEach(function (k) { gotQtys[FridgeShop.itemKey(k)] = saved.gotQtys[k]; });
			return { unticked: saved.unticked.slice(), ticked: (saved.ticked || []).slice(), added: saved.added.slice(), qtys: qtys, got: (saved.got || []).slice(), gotQtys: gotQtys };
		};
		var state = stateOf(s.saved);
		pending.forEach(function (op) { applyShopChange(state, op); });
		var known = {};
		(s.known || []).forEach(function (k) { known[FridgeShop.itemKey(plainItemName(k[0]))] = k[1]; });
		// Often bought, with "Cucumber (more)" from earlier weeks counted as Cucumber
		var oftenItems = [];
		(function () {
			var seen = {};
			(s.often || []).forEach(function (o) {
				var item = plainItemName(o.item), key = FridgeShop.itemKey(item);
				if (!item || seen[key]) return;
				seen[key] = true;
				oftenItems.push({ item: item, section: o.section });
			});
		})();
		var sectionNames = s.sections.map(function (x) { return x.name; });
		var list = null;
		var groupsEl = el("div", { class: "stack", style: "gap:16px" });
		var oftenEl = el("div", { class: "frow" });
		var printBtn = el("button", { type: "button", class: "btn primary", onclick: function () { window.print(); } });
		var shopBtns = el("div", { class: "frow" }); // Shop with the app, Done shopping…
		var doneBtn = el("button", { type: "button", class: "btn primary", onclick: function () { doneShop(); } }, "Done shopping");
		printBtn.classList.add("printbtn");
		var printBar = el("div", { class: "stack savebar" }, printBtn, doneBtn);
		// adding something: a + button that stays in reach while the list scrolls, opening the add panel
		var addFab = el("button", { type: "button", class: "fab", "aria-label": "Add something to the list", onclick: function () { openAdd(); } }, el("span", { class: "fabplus", "aria-hidden": "true" }, "+"), "Add");
		var viewRow = el("div", { class: "frow" });
		var info = el("div", { class: "card small" });
		var setView = function (v) {
			shopView = v;
			try { localStorage.setItem("dinners.shopView", v); } catch (e) { /* just for now */ }
			draw();
		};
		var saveTimer = null;

		var build = function () {
			list = FridgeShop.buildList({ dinners: s.dinners, recipes: s.recipes, household: s.household, regulars: s.regulars,
				added: state.added, unticked: state.unticked, ticked: state.ticked, qtys: state.qtys, got: state.got, gotQtys: state.gotQtys, sections: s.sections, order: s.order });
		};
		var rowsToSave = function () {
			var rows = [];
			list.groups.forEach(function (g) { g.items.forEach(function (x) { rows.push({ buy: x.ticked, item: x.name, qty: x.qty, section: x.section, from: x.from, own: x.own, got: x.got, gotQty: x.gotQty }); }); });
			return rows;
		};
		var sigOf = function (rows) { return rows.map(function (x) { return [x.item, x.qty, x.buy ? 1 : 0].concat(x.own ? [x.own] : []).concat(x.got ? ["got"] : []).join("|"); }).join("\n"); };
		// keep this phone's copy up to date (with the changes not saved yet), so coming back shows
		// the list as you left it, even if the Sheet couldn't be reached
		var keepCopy = function () {
			s.pending = pending.slice();
			s.saved.sig = base;
			storePut(storeAt, s);
			mine = s;
		};
		var sending = false, again = false, tries = 0, failed = false, retryTimer = null;
		var myToken = screenToken;
		// no signal (in the shop): tried again every half a minute, and when the phone is back
		// online, while the list is open. Closed, the changes wait on the phone for the next time.
		var retry = function () { if (pending.length && !sending && myToken === screenToken && current.name === "shopping") send(); };
		shopRetry = retry;
		var send = function () {
			if (sending) { again = true; return; }
			sending = true;
			var rows = rowsToSave();
			var sent = pending.length;
			call("shopSave", { week: s.week.start, rows: rows, base: base }).then(function (res) {
				sending = false;
				if (res && res.conflict) {
					// another phone saved first: start from what the Sheet has now, put this phone's
					// changes on top, and save that (so neither phone's changes are lost)
					if (++tries > 3) { toast("The list wasn't saved: another phone keeps changing it. Open the list again."); return; }
					s.saved = res.saved;
					base = res.saved.sig;
					state = stateOf(res.saved);
					pending.forEach(function (op) { applyShopChange(state, op); });
					draw(); keepCopy(); send();
					return;
				}
				tries = 0;
				failed = false;
				pending = pending.slice(sent);
				base = res && typeof res.sig === "string" ? res.sig : sigOf(rows);
				var qtys = {};
				list.groups.forEach(function (g) { g.items.forEach(function (x) { if (x.own) qtys[x.name] = x.own; }); });
				s.saved = { any: true, unticked: state.unticked.slice(), ticked: state.ticked.slice(), added: state.added.slice(), qtys: qtys, got: state.got.slice(), gotQtys: Object.assign({}, state.gotQtys), sig: base };
				keepCopy();
				if (again) { again = false; send(); }
			}).catch(function (e) {
				sending = false;
				if (!failed) toast("The list wasn't saved yet: " + e.message + " It's kept on this phone and tried again.");
				failed = true;
				clearTimeout(retryTimer);
				retryTimer = setTimeout(retry, 30000);
			});
		};
		var save = function (now) {
			touched = touched || !now;
			keepCopy();
			clearTimeout(saveTimer);
			saveTimer = setTimeout(send, now ? 0 : 900);
		};
		var change = function (op) {
			pending.push(op);
			applyShopChange(state, op);
			draw(); save();
			if (leftoverWeek() === s.week.start && !list.count) rememberLeftovers(s.week.start, 0);
		};
		var lineFor = function (key) {
			var on = null;
			if (list) list.groups.forEach(function (g) { g.items.forEach(function (x) { if (x.key === key) on = x; }); });
			return on;
		};
		/* Something bought already (2 cucumbers at the big shop) and wanted again mid-week: a new
		 * line, "Cucumber (more)", to buy, rather than adding to the one that's crossed off. If that
		 * gets bought too, the next is "Cucumber (more 2)". */
		var nameToAdd = function (item) {
			var on = lineFor(FridgeShop.itemKey(item));
			if (!on || !on.got) return item;
			var base = plainItemName(item);
			for (var n = 1; n < 50; n++) {
				var name = base + (n === 1 ? " (more)" : " (more " + n + ")");
				var x = lineFor(FridgeShop.itemKey(name));
				if (!x || !x.got) return name;
			}
			return item;
		};
		// on the list to buy (ticked or not); something only bought already doesn't count
		var onList = function (item) { var x = lineFor(FridgeShop.itemKey(nameToAdd(item))); return Boolean(x && !x.got); };
		var toggle = function (x) { change({ op: x.ticked ? "untick" : "tick", item: x.name }); };
		var removeAdded = function (x) {
			change({ op: "remove", item: x.name });
			toast(x.name + " taken off");
		};
		// returns what to say about it
		var addItem = function (item, section) {
			var name = nameToAdd(item);
			var waiting = name !== item ? lineFor(FridgeShop.itemKey(name)) : null; // "Cucumber (more)" on already
			if (waiting && waiting.ticked) { toast(name + " is already on the list"); return name + " is already on the list"; }
			change({ op: "add", item: name, section: section });
			var msg = name + " added to " + section + (name !== item ? ", apart from the ones bought already" : "");
			toast(msg);
			return msg;
		};
		// a different amount: 1 bag of carrots, not the 3 carrots the recipes need; 2 milk this week, not 3
		var editQty = function (x) {
			openSheet(x.name + ": how many?", function (close) {
				var set = function (v) { change({ op: "qty", item: x.name, qty: v }); close(); toast(v ? x.name + ": " + v : x.name + ": back to " + (x.auto || "no amount")); };
				var input = el("input", { class: "field", type: "text", maxlength: "40", placeholder: "or type, e.g. 1kg bag", autocomplete: "off", enterkeyhint: "done", "aria-label": "Amount", value: x.own });
				var use = function () { var v = input.value.replace(/\s+/g, " ").trim(); if (v) set(v); else input.focus(); };
				input.addEventListener("keydown", function (e) { if (e.key === "Enter") use(); });
				return el("div", { class: "stack", style: "gap:12px" },
					el("div", { class: "small muted" }, x.source === "regular" ? "Every week: " + (x.auto || "no amount set") : x.source === "added" ? "Added by hand" : "The recipes need: " + (x.auto || "no amount")),
					el("div", { class: "qtygrid" }, [1, 2, 3, 4, 5, 6].map(function (n) {
						return el("button", { type: "button", "aria-pressed": String(x.own === String(n)), onclick: function () { set(String(n)); } }, String(n));
					})),
					el("div", { class: "typerow" }, input, el("button", { type: "button", class: "btn primary usebtn", onclick: use }, "Use")),
					x.own ? el("button", { type: "button", class: "btn", onclick: function () { set(""); } }, "Back to " + (x.auto || "no amount")) : null);
			});
		};

		// shopping with the app: tap things as they go in the basket
		var gotIt = function (x, yes) { change({ op: "got", item: x.name, got: yes, need: x.need }); };
		var startShop = function () { setShopMode(s.week.start); window.scrollTo(0, 0); draw(); };
		var finishShop = function () {
			setShopMode("");
			rememberLeftovers(s.week.start, list.count);
			window.scrollTo(0, 0);
			draw();
			toast(list.count ? list.count + " still to get: they stay on this list" : "All done");
		};
		var doneShop = function () {
			if (!list.count) { finishShop(); return; }
			openSheet("Done shopping?", function (close) {
				return el("div", { class: "stack", style: "gap:12px" },
					el("div", null, list.count + " thing" + (list.count === 1 ? " isn't" : "s aren't") + " crossed off. " + (list.count === 1 ? "It stays" : "They stay") + " on this week's list, to pick up later."),
					el("button", { type: "button", class: "btn primary", onclick: function () { close(); finishShop(); } }, "Finish"),
					el("button", { type: "button", class: "btn", onclick: close }, "Keep shopping"));
			});
		};
		// shopped from the printout: everything was bought except what you say you didn't get
		var afterPrintout = function () {
			var missed = {};
			openSheet("What didn't you get?", function (close) {
				var toGet = [];
				list.groups.forEach(function (g) { g.items.forEach(function (x) { if (x.ticked && !x.got) toGet.push(x); }); });
				var grid = el("div", { class: "frow" }, toGet.map(function (x) {
					var b = el("button", { type: "button", class: "toggle sec", "aria-pressed": "false", onclick: function () {
						missed[x.key] = !missed[x.key];
						b.setAttribute("aria-pressed", String(missed[x.key]));
					} }, x.label);
					return b;
				}));
				return el("div", { class: "stack", style: "gap:12px" },
					el("div", { class: "small muted" }, "Tap anything you didn't get. Everything else is marked as bought; the rest stays on this week's list."),
					grid,
					el("button", { type: "button", class: "btn primary", onclick: function () {
						close();
						toGet.forEach(function (x) { if (!missed[x.key]) { var op = { op: "got", item: x.name, got: true, need: x.need }; pending.push(op); applyShopChange(state, op); } });
						draw(); save();
						finishShop();
					} }, "Done"));
			});
		};

		var draw = function () {
			build();
			var shopping = shopModeWeek() === s.week.start;
			var addedOnly = !shopping && shopView === "added";
			var after = list.gotCount > 0; // some things bought already: the rest are "still to get"
			var nAdded = 0;
			var pickUp = function (x) { return (x.added || (after && x.ticked)) && !x.got; }; // the mid-week trip: added things, and what the big shop missed
			list.groups.forEach(function (g) { g.items.forEach(function (x) { if (pickUp(x)) nAdded++; }); });
			viewRow.textContent = "";
			add(viewRow, [
				el("button", { type: "button", class: "toggle", "aria-pressed": String(!addedOnly), onclick: function () { setView("all"); } }, "Everything"),
				el("button", { type: "button", class: "toggle", "aria-pressed": String(addedOnly), onclick: function () { setView("added"); } }, (after ? "Still to get (" : "Added by hand (") + nAdded + ")")
			]);
			viewRow.style.display = shopping ? "none" : "";
			info.textContent = "";
			info.style.display = addedOnly ? "none" : "";
			if (shopping) add(info, [el("b", null, "Shopping now. "), "Tap things as they go in the basket. ", el("b", null, list.count + " to get.")]);
			else if (!addedOnly) add(info, ["Everything for " + s.week.range + " is ticked to buy. ", el("b", null, "Untick what you already have."),
				fromText(s) ? el("div", { class: "muted", style: "margin-top:4px" }, fromText(s)) : null]);
			printBar.style.display = addedOnly ? "none" : "";
			addFab.style.display = shopping ? "none" : "";
			groupsEl.textContent = "";
			var bought = [];
			list.groups.forEach(function (g) { g.items.forEach(function (x) { if (x.ticked && x.got) bought.push(x); }); });
			var basketRow = function (x) {
				return el("div", { class: "srow got" },
					el("button", { type: "button", class: "stoggle", "aria-pressed": "true", "aria-label": x.label + ": bought. Tap if it isn't.", onclick: function () { gotIt(x, false); } },
						el("span", { class: "sbox", html: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>' }),
						el("span", { class: "stext" }, el("span", { class: "sname" }, x.label), el("span", { class: "sfrom" }, x.section))));
			};
			list.groups.forEach(function (g) {
				var items = g.items.filter(function (x) { return !(x.ticked && x.got); }); // bought: further down
				if (addedOnly) items = items.filter(pickUp);
				if (shopping) {
					items = items.filter(function (x) { return x.ticked; });
					if (!items.length) return;
					groupsEl.appendChild(el("section", { class: "stack", style: "gap:6px" },
						el("h2", null, g.name),
						el("div", { class: "shopcard" }, items.map(function (x) {
							return el("div", { class: "srow" },
								el("button", { type: "button", class: "stoggle", "aria-label": x.label + ": tap when it's in the basket", onclick: function () { gotIt(x, true); } },
									el("span", { class: "sbox empty" }),
									el("span", { class: "stext" }, el("span", { class: "sname" }, x.label), x.own || x.check ? el("span", { class: "sfrom" }, x.own ? "Changed from " + (x.auto || "no amount") : "Check the cupboard") : null)));
						}))));
					return;
				}
				if (!items.length) return;
				groupsEl.appendChild(el("section", { class: "stack", style: "gap:6px" },
					el("h2", null, g.name),
					el("div", { class: "shopcard" }, items.map(function (x) {
						return el("div", { class: "srow" + (x.ticked ? "" : " off") },
							el("button", { type: "button", class: "stoggle", "aria-pressed": String(x.ticked), onclick: function () { toggle(x); } },
								el("span", { class: "sbox", html: x.ticked ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>' : "" }),
								el("span", { class: "stext" }, el("span", { class: "sname" }, x.label),
									el("span", { class: "sfrom" }, (x.extra ? "More than you bought \u00b7 " : after && x.ticked ? "Still to get \u00b7 " : "") + (x.own ? "Changed from " + (x.auto || "no amount") + " \u00b7 " : "") + (x.check ? "Check the cupboard \u00b7 " : "") + x.from))),
							el("button", { type: "button", class: "qtybtn" + (x.own ? " set" : ""), "aria-label": "Change how many " + x.name, onclick: function () { editQty(x); } }, x.own ? (x.qty || x.own) : "\u00b1"),
							x.source === "added" ? el("button", { type: "button", class: "x", "aria-label": "Take " + x.name + " off the list", onclick: function () { removeAdded(x); } }, "\u00d7") : null);
					}))));
			});
			if (bought.length && !addedOnly) {
				groupsEl.appendChild(shopping
					? el("section", { class: "stack", style: "gap:6px" }, el("h2", null, "In the basket (" + bought.length + ")"), el("div", { class: "shopcard" }, bought.map(basketRow)))
					: el("details", { class: "bought" }, el("summary", null, "Bought (" + bought.length + ")"), el("div", { class: "shopcard" }, bought.map(basketRow))));
			}
			if (shopping && !list.count) {
				groupsEl.insertBefore(el("div", { class: "card stack" }, el("b", null, "Everything's in the basket."), el("span", { class: "muted" }, "Tap Done shopping.")), groupsEl.firstChild);
			}
			if (addedOnly && !nAdded) {
				groupsEl.appendChild(el("div", { class: "card stack" },
					el("b", null, "Nothing added by hand yet."),
					el("span", { class: "muted" }, "Add things below as you think of them, then come back here in the shop.")));
			} else if (!list.groups.some(function (g) { return g.items.length; })) {
				groupsEl.appendChild(el("div", { class: "card stack" },
					el("b", null, "Nothing on the list yet."),
					el("span", { class: "muted" }, s.dinners.length ? "" : "No dinners with a recipe (or baking) are planned for " + s.week.range + ".")));
			}
			printBtn.textContent = "";
			add(printBtn, [icon("print"), "Print " + list.count + " item" + (list.count === 1 ? "" : "s")]);
			printBtn.disabled = list.count === 0;
			printBtn.style.display = shopping ? "none" : "";
			doneBtn.style.display = shopping ? "" : "none";
			shopBtns.textContent = "";
			if (!shopping && !addedOnly && list.count) add(shopBtns, [
				el("button", { type: "button", class: "toggle", onclick: startShop }, "Shop with the app"),
				el("button", { type: "button", class: "toggle", onclick: afterPrintout }, "Done shopping\u2026")]);
			// Often bought: not already on the list
			oftenEl.textContent = "";
			oftenItems.filter(function (o) { return !onList(o.item); }).slice(0, 8).forEach(function (o) {
				oftenEl.appendChild(el("button", { type: "button", class: "toggle", onclick: function () {
					var sec = o.section || known[FridgeShop.itemKey(o.item)] || FridgeShop.OTHER;
					addedNote.textContent = addItem(o.item, sec);
				} }, "+ " + o.item));
			});
			drawPaper();
		};

		// the printed page (only shown when printing)
		var paperEl = el("div", { id: "printsheet" });
		var drawPaper = function () {
			var p = FridgeShop.paper(list);
			paperEl.textContent = "";
			add(paperEl, [
				el("div", { class: "phead" }, el("b", null, "Shopping · " + dayText(today)), el("span", null, "for " + s.week.range)),
				el("div", { class: "pcols", style: "grid-template-columns:repeat(" + Math.max(1, p.columns.length) + ",minmax(0,1fr))" }, p.columns.map(function (c) {
					var fill = el("div", { class: "pfill" });
					for (var i = 0; i < 40; i++) fill.appendChild(el("div", { class: "pline" }, ""));
					return el("div", { class: "pcol" }, el("div", { class: "ptitle" }, c.name), c.lines.map(function (l) {
						return el("div", { class: "pline" + (l.text ? " filled" : "") }, l.text);
					}), fill);
				})),
				p.blocks.map(function (b) {
					return el("div", { class: "pblock" }, el("div", { class: "ptitle left" }, b.name),
						el("div", { class: "pgrid" }, b.lines.map(function (l) { return el("div", { class: "pline" + (l.text ? " filled" : "") }, l.text); })));
				})
			]);
		};
		var old = document.getElementById("printsheet");
		if (old) old.remove();
		document.body.appendChild(paperEl);

		// adding something (in a panel from the + button)
		var input = el("input", { id: "additem", class: "field", type: "text", maxlength: "80", placeholder: "e.g. birthday candles", autocomplete: "off", enterkeyhint: "done" });
		var chosen = null;
		var secRow = el("div", { class: "frow" });
		var suggestEl = el("div", { class: "acl", role: "listbox", "aria-label": "Suggestions" });
		var addedNote = el("div", { class: "small addednote", role: "status" });
		var drawSections = function () {
			secRow.textContent = "";
			sectionNames.forEach(function (n) {
				secRow.appendChild(el("button", { type: "button", class: "toggle sec", "aria-pressed": String(chosen === n), onclick: function () { chosen = n; drawSections(); } }, n));
			});
		};
		// after adding: a line in the panel (a toast would be hidden behind it), and ready for the next
		var addedOne = function (msg) {
			addedNote.textContent = msg;
			input.value = "";
			chosen = null;
			drawSections();
			drawSuggestions();
			input.focus();
		};
		var addNow = function () {
			var t = input.value.replace(/\s+/g, " ").trim();
			if (!t) { input.focus(); return; }
			if (!chosen) { addedNote.textContent = "Which section? Tap one below."; return; }
			var name = t.charAt(0).toUpperCase() + t.slice(1);
			addedOne(addItem(name, chosen));
		};
		/* Autocomplete: from 3 letters, up to 6 things the app knows (the Ingredients tab, the
		 * regulars, things added in earlier weeks), matching the start of any word: "chick" finds
		 * "Chicken thighs", "flou" finds "Gluten-free self-raising flour". Tapping one adds it to
		 * its section; one already on the list is ticked rather than added twice. */
		var knownItems = [];
		(function () {
			var seen = {};
			(s.known || []).forEach(function (k) {
				var name = plainItemName(String(k[0] || "")); // "Cucumber (more)" from an earlier week is just Cucumber
				var key = FridgeShop.itemKey(name);
				if (!name || seen[key]) return;
				seen[key] = true;
				knownItems.push({ item: name.charAt(0).toUpperCase() + name.slice(1), section: k[1], low: name.toLowerCase() });
			});
		})();
		var suggestFor = function (typed) {
			var q = typed.replace(/\s+/g, " ").trim().toLowerCase();
			if (q.length < 3) return [];
			var re = new RegExp("(^|[\\s\\-(/])" + q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			return knownItems.filter(function (k) { return re.test(k.low); }).sort(function (a, b) {
				var sa = a.low.indexOf(q) === 0 ? 0 : 1, sb = b.low.indexOf(q) === 0 ? 0 : 1;
				return sa - sb || a.low.length - b.low.length || a.low.localeCompare(b.low);
			}).slice(0, 6);
		};
		var pickSuggestion = function (k) {
			var on = lineFor(FridgeShop.itemKey(nameToAdd(k.item))); // bought already: a new line for more
			if (on && on.ticked && !on.got) { addedOne(on.name + " is already on the list"); return; }
			if (on && !on.got) { change({ op: "tick", item: on.name }); addedOne(on.name + " ticked to buy"); return; }
			if (sectionNames.indexOf(k.section) === -1) { // a section the list doesn't have now: pick one
				input.value = k.item;
				chosen = null;
				drawSections();
				drawSuggestions();
				addedNote.textContent = "Which section? Tap one below.";
				return;
			}
			addedOne(addItem(k.item, k.section));
		};
		var drawSuggestions = function () {
			suggestEl.textContent = "";
			suggestFor(input.value).forEach(function (k) {
				var on = onList(k.item);
				var bought = !on && lineFor(FridgeShop.itemKey(k.item));
				suggestEl.appendChild(el("button", { type: "button", class: "acitem", role: "option", onclick: function () { pickSuggestion(k); } },
					el("b", null, k.item), el("span", { class: "small muted" }, (on ? "on the list \u00b7 " : bought ? "bought already \u00b7 " : "") + (k.section || ""))));
			});
		};
		input.addEventListener("input", function () {
			touched = true;
			addedNote.textContent = "";
			var k = known[FridgeShop.itemKey(input.value)];
			if (k && sectionNames.indexOf(k) !== -1) { chosen = k; drawSections(); }
			drawSuggestions();
		});
		input.addEventListener("keydown", function (e) { if (e.key === "Enter") addNow(); });
		drawSections();
		var openAdd = function () {
			addedNote.textContent = "";
			openSheet("Add to the list", function () {
				return el("div", { class: "stack", style: "gap:10px" },
					el("div", { class: "typerow" }, input, el("button", { type: "button", class: "btn primary usebtn", onclick: addNow }, "Add")),
					suggestEl, addedNote,
					el("div", { class: "small muted" }, "Section:"), secRow,
					s.often && s.often.length ? el("div", { class: "small muted" }, "Often bought:") : null, oftenEl);
			});
			drawSuggestions();
			input.focus(); // straight away (in the tap), so a phone opens its keyboard
		};

		// "This week · Thu 12 Nov" (its last day, the next big shop) and "Next week · Fri 13 Nov" (its first day)
		var weekBtn = function (n) {
			var w = s.weeks[n];
			return el("button", { type: "button", class: "toggle", "aria-pressed": String(s.offset === n), onclick: function () { if (s.offset !== n) { shopOffset = n; shopOffsetChosen = true; shopShownWeek = w.start; screenToken++; screenShopping(); } } },
				n ? "Next week \u00b7 " + dayText(w.start) : "This week \u00b7 " + dayText(w.start, 6));
		};

		draw();
		main.textContent = "";
		add(main, [
			el("div", { class: "row", style: "align-items:baseline" }, el("h1", null, "Shopping"), el("span", { class: "small muted" }, dayText(today))),
			el("div", { class: "frow" }, weekBtn(0), weekBtn(1)),
			viewRow,
			info,
			shopBtns,
			groupsEl,
			printBar,
			addFab
		]);
		// the Sheet's Shopping list tab follows the list, if it has changed (new dinners, new regulars)
		syncSheet = function () { if (pending.length || sigOf(rowsToSave()) !== base) save(true); };
	}, function (e) { showError(main, e, screenShopping); }).then(function () {
		if (touched && mine) storePut(storeAt, mine); // the Sheet's answer was from before your changes
		else if (syncSheet && current.name === "shopping") syncSheet();
	});
}

// "Cucumber (more)", "Cucumber (more 2)": a second lot of something bought already; the thing itself is Cucumber
function plainItemName(name) { return String(name || "").replace(/\s*\(more(?: \d+)?\)\s*$/i, "").trim(); }

/** One change to the shopping list, on its state: tick, untick, add, remove (an added thing), bought or an amount. */
function applyShopChange(state, op) {
	var key = FridgeShop.itemKey(op.item);
	var other = function (n) { return FridgeShop.itemKey(n) !== key; };
	if (op.op === "tick" || op.op === "untick") {
		state.unticked = state.unticked.filter(other);
		state.ticked = state.ticked.filter(other);
		(op.op === "untick" ? state.unticked : state.ticked).push(op.item);
	} else if (op.op === "add") {
		state.unticked = state.unticked.filter(other);
		if (state.ticked.every(other)) state.ticked.push(op.item);
		if (!state.added.some(function (a) { return FridgeShop.itemKey(a.item) === key; })) state.added.push({ item: op.item, qty: "", section: op.section });
	} else if (op.op === "remove") {
		state.added = state.added.filter(function (a) { return FridgeShop.itemKey(a.item) !== key; });
	} else if (op.op === "got") {
		state.got = (state.got || []).filter(other);
		state.gotQtys = state.gotQtys || {};
		delete state.gotQtys[key];
		if (op.got) { state.got.push(op.item); if (op.need) state.gotQtys[key] = op.need; }
	} else if (op.op === "qty") {
		state.qtys = state.qtys || {};
		if (op.qty) state.qtys[key] = op.qty;
		else delete state.qtys[key];
	}
	return state;
}

/* ---------------- settings ---------------- */
function screenSettings(first) {
	var s = getSettings();
	var url = el("input", { id: "url", class: "field", type: "url", inputmode: "url", autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: "https://script.google.com/macros/s/.../exec" });
	var secret = el("input", { id: "secret", class: "field", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
	url.value = s.url || "";
	secret.value = s.secret || "";
	var status = el("div", { class: "small", role: "status" });
	var save = el("button", { type: "button", class: "btn primary" }, "Save and test");
	save.addEventListener("click", function () {
		saveSettings({ url: url.value.trim(), secret: secret.value.trim() });
		status.textContent = "Testing\u2026";
		call("ping").then(function () {
			status.textContent = "Connected.";
			changed();
			toast("Connected to the Sheet");
			go("week", {}, true);
		}).catch(function (e) { status.textContent = e.message; });
	});
	main.textContent = "";
	add(main, [
		!first ? el("button", { type: "button", class: "back", onclick: back }, icon("back"), "Back") : null,
		el("h1", null, first ? "Set up this phone" : "Settings"),
		el("p", { class: "muted", style: "margin:0" }, "The easiest way: in the Dinner recipes Sheet, use Fridge > Phone app setup link, send the link to this phone and open it. Or paste the two values here."),
		el("section", { class: "card stack" },
			el("label", { class: "lab", for: "url" }, "Web app URL"), url,
			el("label", { class: "lab", for: "secret" }, "Secret"), secret),
		save, status
	]);
}

/** An Apps Script web app's address (or the test server's): nothing else gets this phone's secret. */
var WEB_APP_URL = /^(?:https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]{20,}\/exec|http:\/\/localhost:\d+\/exec)$/;
var pendingSetup = null; // a setup link for a different Sheet, waiting for "Use the new link"

/**
 * A setup link: #setup=<base64 of {url, secret}>, then removed from the address.
 * Returns "saved", "same" (already set up like that), "ask" (this phone is set up for another
 * Sheet: the person chooses), "bad" (not a setup link this app can use) or false (no link).
 */
function takeSetupLink() {
	var m = /[#&]setup=([A-Za-z0-9_-]+)/.exec(location.hash);
	if (!m) return false;
	var result = "bad";
	try {
		var b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
		while (b64.length % 4) b64 += "=";
		var v = JSON.parse(atob(b64));
		if (v && typeof v.url === "string" && WEB_APP_URL.test(v.url) && typeof v.secret === "string" && v.secret) {
			var now = getSettings();
			if (now.url === v.url && now.secret === v.secret) result = "same";
			else if (now.url && now.secret) { pendingSetup = { url: v.url, secret: v.secret }; result = "ask"; }
			else {
				saveSettings({ url: v.url, secret: v.secret });
				setTimeout(function () { toast("This phone is set up. Add it to your home screen."); }, 300);
				result = "saved";
			}
		}
	} catch (e) { /* not a valid link */ }
	if (result === "bad") setTimeout(function () { toast("That setup link isn't right. Make a new one in the Sheet: Fridge > Phone app setup link."); }, 300);
	try { history.replaceState(null, "", location.pathname); } catch (e) { /* ignore */ }
	return result;
}

/** The last few letters of a web app's address, to tell two apart. */
function shortUrl(url) {
	var m = /\/s\/([A-Za-z0-9_-]+)\/exec/.exec(url || "");
	return m ? "\u2026" + m[1].slice(-6) : url;
}

function screenSetupConfirm() {
	var v = pendingSetup;
	if (!v) return go("week", {}, true);
	var now = getSettings();
	main.textContent = "";
	add(main, [
		el("h1", null, "Use this setup link?"),
		el("p", null, "This phone is already set up for a Sheet (web app ", el("b", null, shortUrl(now.url)), "). The link you opened is for ",
			now.url === v.url ? "the same web app with a new secret." : el("span", null, "a different one (", el("b", null, shortUrl(v.url)), ")."),
			" Only use it if it came from you, from Fridge > Phone app setup link in the Sheet."),
		el("div", { class: "stack" },
			el("button", { type: "button", class: "btn primary", onclick: function () {
				saveSettings({ url: v.url, secret: v.secret });
				pendingSetup = null;
				storeForget(); changed();
				toast("This phone is set up with the new link.");
				go("week", {}, true);
			} }, "Use the new link"),
			el("button", { type: "button", class: "btn", onclick: function () { pendingSetup = null; go("week", {}, true); } }, "Keep the current setup"))
	]);
}

/* ---------------- start ---------------- */
function parseHash(hash) {
	var m = /^#?([a-z]+)(?:\?(.*))?$/.exec(hash || "");
	var args = {};
	try {
		if (m && m[2]) m[2].split("&").forEach(function (p) { var kv = p.split("="); args[kv[0]] = decodeURIComponent(kv[1] || ""); });
	} catch (e) {
		return { name: "week", args: {} }; // a damaged link (cut short, say): start at the week
	}
	return { name: m ? m[1] : "week", args: args };
}
// a setup link opened while the app is already open in this tab
window.addEventListener("hashchange", function () {
	if (!/[#&]setup=/.test(location.hash)) return;
	var got = takeSetupLink();
	if (got === "saved") { storeForget(); changed(); go("week", {}, true); }
	else if (got === "ask") go("setup", {}, true);
});
var first = takeSetupLink() === "ask" ? { name: "setup", args: {} } : parseHash(location.hash);
go(first.name, first.args, true);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(function () { /* fine without */ });
