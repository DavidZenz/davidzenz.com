import { readFile, writeFile } from "node:fs/promises";

// https://podcasts.apple.com/de/podcast/wirtschaft-neu-lesen/id6834777851
const SHOW_ID = "6834777851";
const COUNTRY = "de";
const LOOKUP_URL = `https://itunes.apple.com/lookup?id=${SHOW_ID}&entity=podcastEpisode&country=${COUNTRY}&limit=200`;
const SPOTIFY_SHOW_URL = "https://open.spotify.com/show/1WPUwprHMZAM3TUjy8jYB4";
const YOUTUBE_FEED_URL = "https://www.youtube.com/feeds/videos.xml?channel_id=UC1hsyjCo7LgMwiZSmeAfksQ";
const OUT_FILE = new URL("../src/_data/podcast.json", import.meta.url);

/** The show notes open with a summary paragraph; chapters and links follow on later lines. */
const summary = (text) => (text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";

/** Drop Apple's "uo" tracking parameter, keep "i" (the episode id). */
function cleanUrl(href) {
  const url = new URL(href);
  url.searchParams.delete("uo");
  return url.href;
}

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} responded ${res.status} ${res.statusText}`);
  return res;
}

// "Book – Author | Wirtschaft Neu Lesen #2" -> title + number. All platforms use the same titles.
const TITLE_RE = /^(.*?)\s*\|\s*Wirtschaft Neu Lesen\s*#(\d+)\s*$/i;
const episodeNumber = (title) => {
  const m = TITLE_RE.exec(title ?? "");
  return m ? Number(m[2]) : null;
};

/** Spotify's API needs credentials, so: episode ids from the public show page, titles from its oEmbed API. */
async function spotifyLinks() {
  const html = await (await get(SPOTIFY_SHOW_URL)).text();
  const ids = [...new Set([...html.matchAll(/episode[/:]([A-Za-z0-9]{22})/g)].map((m) => m[1]))];
  const links = new Map();
  for (const id of ids) {
    const url = `https://open.spotify.com/episode/${id}`;
    const { title } = await (await get(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`)).json();
    const number = episodeNumber(title);
    if (number !== null) links.set(number, url);
  }
  return links;
}

/** YouTube's channel feed lists only the 15 newest uploads, Shorts included. */
async function youtubeLinks() {
  const xml = await (await get(YOUTUBE_FEED_URL)).text();
  const links = new Map();
  for (const [, entry] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const id = /<yt:videoId>([\w-]+)</.exec(entry)?.[1];
    const number = episodeNumber(/<title>([^<]*)</.exec(entry)?.[1]);
    if (id && number !== null && !entry.includes("/shorts/")) links.set(number, `https://www.youtube.com/watch?v=${id}`);
  }
  return links;
}

/** Fill in links for one platform. Links already saved in podcast.json are kept and never looked up again. */
async function addLinks(episodes, cached, platform, lookup) {
  for (const ep of episodes) {
    const known = cached.find((c) => c.id === ep.id)?.links?.[platform];
    if (known) ep.links[platform] = known;
  }
  const missing = episodes.filter((ep) => ep.number !== null && !ep.links[platform]);
  if (!missing.length) return;
  try {
    const found = await lookup();
    for (const ep of missing) {
      if (found.has(ep.number)) ep.links[platform] = found.get(ep.number);
      else console.warn(`[fetch-podcast] no ${platform} link found for episode ${ep.number}`);
    }
  } catch (err) {
    console.warn(`[fetch-podcast] skipping ${platform} links: ${err.message}`);
  }
}

function toEpisode(e) {
  const title = TITLE_RE.exec(e.trackName)?.[1] ?? e.trackName;
  return {
    id: e.trackId,
    number: episodeNumber(e.trackName),
    title: title.replace(/\s+-\s+/g, " – "),
    description: summary(e.description),
    date: e.releaseDate,
    minutes: e.trackTimeMillis ? Math.round(e.trackTimeMillis / 60000) : null,
    links: { apple: cleanUrl(e.trackViewUrl) },
  };
}

/**
 * Highest episode number first (the pilot, #0, was released after #1).
 * An episode without a number goes just above the highest one released before it.
 */
function sortEpisodes(episodes) {
  const rank = (ep) =>
    ep.number ?? Math.max(-1, ...episodes.filter((o) => o.number !== null && o.date <= ep.date).map((o) => o.number)) + 0.5;
  return [...episodes].sort((a, b) => rank(b) - rank(a) || new Date(b.date) - new Date(a.date));
}

async function main() {
  try {
    const { results = [] } = await (await get(LOOKUP_URL)).json();

    const episodes = sortEpisodes(results.filter((r) => r.wrapperType === "podcastEpisode").map(toEpisode));
    if (!episodes.length) throw new Error("Apple returned no episodes");

    const current = await readFile(OUT_FILE, "utf8").catch(() => "");
    const cached = current ? JSON.parse(current).episodes : [];
    await addLinks(episodes, cached, "spotify", spotifyLinks);
    await addLinks(episodes, cached, "youtube", youtubeLinks);

    const next = JSON.stringify({ episodes }, null, 2) + "\n";
    if (next === current) return console.log("[fetch-podcast] episodes unchanged");
    await writeFile(OUT_FILE, next);
    console.log(`[fetch-podcast] wrote ${episodes.length} episodes to ${OUT_FILE.pathname}`);
  } catch (err) {
    // Never fail the build over this: the committed podcast.json stays in use.
    console.warn(`[fetch-podcast] keeping cached episodes: ${err.message}`);
  }
}

main();
