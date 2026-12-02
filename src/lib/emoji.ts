/**
 * Emoji helpers for the compose box: `:shortcode:` expansion on send,
 * emoticon replacement at display time, and detection of emoji-only
 * messages. Shortcode names follow GitHub and Slack.
 */

const SHORTCODES: [string, string][] = [
  // faces
  ["smile", "😄"],
  ["smiley", "😃"],
  ["grin", "😁"],
  ["joy", "😂"],
  ["rofl", "🤣"],
  ["laughing", "😆"],
  ["sweat_smile", "😅"],
  ["slightly_smiling_face", "🙂"],
  ["upside_down_face", "🙃"],
  ["wink", "😉"],
  ["blush", "😊"],
  ["innocent", "😇"],
  ["heart_eyes", "😍"],
  ["smiling_face_with_three_hearts", "🥰"],
  ["star_struck", "🤩"],
  ["kissing_heart", "😘"],
  ["yum", "😋"],
  ["stuck_out_tongue", "😛"],
  ["stuck_out_tongue_winking_eye", "😜"],
  ["zany_face", "🤪"],
  ["thinking", "🤔"],
  ["neutral_face", "😐"],
  ["expressionless", "😑"],
  ["unamused", "😒"],
  ["roll_eyes", "🙄"],
  ["grimacing", "😬"],
  ["relieved", "😌"],
  ["smirk", "😏"],
  ["pensive", "😔"],
  ["sleepy", "😪"],
  ["sleeping", "😴"],
  ["mask", "😷"],
  ["nerd_face", "🤓"],
  ["sunglasses", "😎"],
  ["confused", "😕"],
  ["worried", "😟"],
  ["open_mouth", "😮"],
  ["astonished", "😲"],
  ["flushed", "😳"],
  ["pleading_face", "🥺"],
  ["cry", "😢"],
  ["sob", "😭"],
  ["scream", "😱"],
  ["fearful", "😨"],
  ["cold_sweat", "😰"],
  ["disappointed", "😞"],
  ["weary", "😩"],
  ["tired_face", "😫"],
  ["yawning_face", "🥱"],
  ["triumph", "😤"],
  ["angry", "😠"],
  ["rage", "😡"],
  ["exploding_head", "🤯"],
  ["hugs", "🤗"],
  ["partying_face", "🥳"],
  ["money_mouth_face", "🤑"],
  ["nauseated_face", "🤢"],
  ["hot_face", "🥵"],
  ["cold_face", "🥶"],
  ["woozy_face", "🥴"],
  ["clown_face", "🤡"],
  ["skull", "💀"],
  ["ghost", "👻"],
  ["robot", "🤖"],
  ["alien", "👽"],
  ["poop", "💩"],
  // people and hands
  ["shrug", "🤷"],
  ["facepalm", "🤦"],
  ["wave", "👋"],
  ["thumbsup", "👍"],
  ["+1", "👍"],
  ["thumbsdown", "👎"],
  ["-1", "👎"],
  ["clap", "👏"],
  ["pray", "🙏"],
  ["ok_hand", "👌"],
  ["raised_hands", "🙌"],
  ["handshake", "🤝"],
  ["muscle", "💪"],
  ["point_up", "☝️"],
  ["v", "✌️"],
  ["crossed_fingers", "🤞"],
  ["metal", "🤘"],
  ["writing_hand", "✍️"],
  ["eyes", "👀"],
  ["brain", "🧠"],
  ["see_no_evil", "🙈"],
  ["hear_no_evil", "🙉"],
  ["speak_no_evil", "🙊"],
  // hearts and symbols
  ["heart", "❤️"],
  ["broken_heart", "💔"],
  ["two_hearts", "💕"],
  ["sparkling_heart", "💖"],
  ["blue_heart", "💙"],
  ["green_heart", "💚"],
  ["yellow_heart", "💛"],
  ["purple_heart", "💜"],
  ["orange_heart", "🧡"],
  ["black_heart", "🖤"],
  ["white_heart", "🤍"],
  ["sparkles", "✨"],
  ["star", "⭐"],
  ["fire", "🔥"],
  ["tada", "🎉"],
  ["confetti_ball", "🎊"],
  ["balloon", "🎈"],
  ["gift", "🎁"],
  ["trophy", "🏆"],
  ["crown", "👑"],
  ["gem", "💎"],
  ["rocket", "🚀"],
  ["zap", "⚡"],
  ["boom", "💥"],
  ["bulb", "💡"],
  ["warning", "⚠️"],
  ["x", "❌"],
  ["white_check_mark", "✅"],
  ["heavy_check_mark", "✔️"],
  ["check", "✔️"],
  ["question", "❓"],
  ["exclamation", "❗"],
  ["100", "💯"],
  ["zzz", "💤"],
  ["dizzy", "💫"],
  ["speech_balloon", "💬"],
  ["thought_balloon", "💭"],
  ["no_entry", "⛔"],
  ["stop_sign", "🛑"],
  ["recycle", "♻️"],
  ["construction", "🚧"],
  // animals and nature
  ["dog", "🐶"],
  ["cat", "🐱"],
  ["bird", "🐦"],
  ["fish", "🐟"],
  ["bug", "🐛"],
  ["bee", "🐝"],
  ["butterfly", "🦋"],
  ["monkey", "🐵"],
  ["penguin", "🐧"],
  ["turtle", "🐢"],
  ["snake", "🐍"],
  ["octopus", "🐙"],
  ["whale", "🐳"],
  ["unicorn", "🦄"],
  ["sun", "☀️"],
  ["moon", "🌙"],
  ["cloud", "☁️"],
  ["rain_cloud", "🌧️"],
  ["snowflake", "❄️"],
  ["umbrella", "☔"],
  ["rainbow", "🌈"],
  ["ocean", "🌊"],
  ["earth_africa", "🌍"],
  ["earth_americas", "🌎"],
  ["tree", "🌳"],
  ["flower", "🌸"],
  ["rose", "🌹"],
  ["sunflower", "🌻"],
  ["tulip", "🌷"],
  ["seedling", "🌱"],
  ["four_leaf_clover", "🍀"],
  ["maple_leaf", "🍁"],
  ["cactus", "🌵"],
  // food and drink
  ["coffee", "☕"],
  ["tea", "🍵"],
  ["beer", "🍺"],
  ["wine_glass", "🍷"],
  ["champagne", "🍾"],
  ["cocktail", "🍸"],
  ["pizza", "🍕"],
  ["hamburger", "🍔"],
  ["fries", "🍟"],
  ["taco", "🌮"],
  ["sushi", "🍣"],
  ["ramen", "🍜"],
  ["cake", "🍰"],
  ["cookie", "🍪"],
  ["doughnut", "🍩"],
  ["ice_cream", "🍨"],
  ["popcorn", "🍿"],
  ["apple", "🍎"],
  ["banana", "🍌"],
  ["strawberry", "🍓"],
  ["lemon", "🍋"],
  ["watermelon", "🍉"],
  ["avocado", "🥑"],
  ["bread", "🍞"],
  ["cheese", "🧀"],
  ["egg", "🥚"],
  // objects
  ["computer", "💻"],
  ["phone", "📱"],
  ["email", "📧"],
  ["calendar", "📅"],
  ["memo", "📝"],
  ["pencil", "✏️"],
  ["book", "📖"],
  ["books", "📚"],
  ["newspaper", "📰"],
  ["clipboard", "📋"],
  ["file_folder", "📁"],
  ["page_facing_up", "📄"],
  ["bar_chart", "📊"],
  ["chart_with_upwards_trend", "📈"],
  ["chart_with_downwards_trend", "📉"],
  ["bell", "🔔"],
  ["mute", "🔇"],
  ["loud_sound", "🔊"],
  ["mega", "📣"],
  ["lock", "🔒"],
  ["unlock", "🔓"],
  ["key", "🔑"],
  ["link", "🔗"],
  ["hammer", "🔨"],
  ["wrench", "🔧"],
  ["gear", "⚙️"],
  ["shield", "🛡️"],
  ["mag", "🔍"],
  ["pushpin", "📌"],
  ["paperclip", "📎"],
  ["scissors", "✂️"],
  ["bookmark", "🔖"],
  ["label", "🏷️"],
  ["package", "📦"],
  ["mailbox", "📫"],
  ["moneybag", "💰"],
  ["dollar", "💵"],
  ["credit_card", "💳"],
  ["shopping_cart", "🛒"],
  ["hourglass", "⌛"],
  ["hourglass_flowing_sand", "⏳"],
  ["clock", "🕐"],
  ["alarm_clock", "⏰"],
  ["stopwatch", "⏱️"],
  ["watch", "⌚"],
  ["battery", "🔋"],
  ["camera", "📷"],
  ["tv", "📺"],
  ["headphones", "🎧"],
  ["microphone", "🎤"],
  ["musical_note", "🎵"],
  ["art", "🎨"],
  ["video_game", "🎮"],
  ["game_die", "🎲"],
  ["dart", "🎯"],
  ["soccer", "⚽"],
  ["basketball", "🏀"],
  ["tennis", "🎾"],
  ["medal", "🏅"],
  ["pill", "💊"],
  ["wastebasket", "🗑️"],
  ["bomb", "💣"],
  ["telescope", "🔭"],
  ["microscope", "🔬"],
  ["satellite", "📡"],
  // places and travel
  ["car", "🚗"],
  ["taxi", "🚕"],
  ["bus", "🚌"],
  ["train", "🚆"],
  ["bike", "🚲"],
  ["airplane", "✈️"],
  ["ship", "🚢"],
  ["fuelpump", "⛽"],
  ["house", "🏠"],
  ["office", "🏢"],
  ["hospital", "🏥"],
  ["school", "🏫"],
  ["mountain", "⛰️"],
  ["world_map", "🗺️"],
  ["door", "🚪"],
  ["bed", "🛏️"],
];

const BY_NAME = new Map(SHORTCODES);

const EMOTICONS = new Map<string, string>([
  [":)", "🙂"],
  [":-)", "🙂"],
  ["(:", "🙂"],
  [":(", "🙁"],
  [":-(", "🙁"],
  [":D", "😀"],
  [":-D", "😀"],
  [";)", "😉"],
  [";-)", "😉"],
  [":P", "😛"],
  [":p", "😛"],
  [":-P", "😛"],
  ["<3", "❤️"],
  ["</3", "💔"],
  [":O", "😮"],
  [":o", "😮"],
  [":/", "😕"],
  [":-/", "😕"],
  [":|", "😐"],
  ["xD", "😆"],
  ["XD", "😆"],
  [":'(", "😢"],
  [":*", "😘"],
  ["B)", "😎"],
]);

const SHORTCODE_RE = /:([A-Za-z0-9_+-]+):/g;
/** A token boundary: text edge, whitespace or punctuation. */
const boundary = (ch: string | undefined) => ch === undefined || !/[A-Za-z0-9]/.test(ch);

/**
 * Replaces each known `:name:`. A token must be bounded by the text edges,
 * whitespace or punctuation, so `12:30:45` and `a:b:` are left alone.
 * Unknown names are left as typed.
 */
export function expandShortcodes(text: string): string {
  if (!text.includes(":")) return text;
  let out = "";
  let cursor = 0;
  SHORTCODE_RE.lastIndex = 0;
  for (let m = SHORTCODE_RE.exec(text); m; m = SHORTCODE_RE.exec(text)) {
    const emoji = BY_NAME.get(m[1]);
    const end = m.index + m[0].length;
    if (!emoji || !boundary(text[m.index - 1]) || !boundary(text[end])) {
      // Not a token. The closing colon may start the next one.
      SHORTCODE_RE.lastIndex = m.index + 1;
      continue;
    }
    out += text.slice(cursor, m.index) + emoji;
    cursor = end;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

/**
 * Replaces standalone emoticons (bounded by whitespace or text edges) with
 * emoji. Tokens that look like URLs are skipped.
 */
export function emoticonsToEmoji(text: string): string {
  if (!/[:;<xXB]/.test(text)) return text;
  return text
    .split(/(\s+)/)
    .map((token) => {
      if (!token || /\s/.test(token)) return token;
      if (token.includes("://") || /^https?/i.test(token)) return token;
      return EMOTICONS.get(token) ?? token;
    })
    .join("");
}

/** Shortcode names starting with `prefix`, with their emoji, for a typeahead. */
export function shortcodeSuggestions(
  prefix: string,
  limit = 6,
): { name: string; emoji: string }[] {
  const p = prefix.toLowerCase();
  const out: { name: string; emoji: string }[] = [];
  for (const [name, emoji] of SHORTCODES) {
    if (!name.startsWith(p)) continue;
    out.push({ name, emoji });
    if (out.length >= limit) break;
  }
  return out;
}

// One emoji: a flag (two regional indicators), a keycap, or a pictograph
// shown as emoji (by default or with a variation selector), plus any skin
// tone and ZWJ-joined parts.
const EMOJI_RE =
  /\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)(?:\p{Emoji_Modifier}|\u200D(?:\p{Emoji_Presentation}|\p{Extended_Pictographic})\uFE0F?)*/gu;

/** True when the text is 1 to `max` emoji, ignoring whitespace. */
export function emojiOnly(text: string, max = 3): boolean {
  const t = text.replace(/\s+/g, "");
  if (!t) return false;
  const found = t.match(EMOJI_RE);
  if (!found || found.length > max) return false;
  return found.join("") === t;
}
