// J: a session name given by hand, cleaned the way main and the relay clean it
// (relay/protocol.cjs cleanSessionName): line breaks and tabs become spaces, other control and
// bidirectional-formatting characters go, the ends are trimmed, and it is cut to 200 characters
// (never inside an emoji). Returns '' when nothing is left: the old name stays.
export const MAX_SESSION_NAME = 200;

export function cleanSessionName(value: string): string {
  let text = value.slice(0, 10_000).replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/gu, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/gu, '').trim();
  if (text.length > MAX_SESSION_NAME) {
    const code = text.charCodeAt(MAX_SESSION_NAME - 1);
    text = text.slice(0, code >= 0xd800 && code <= 0xdbff ? MAX_SESSION_NAME - 1 : MAX_SESSION_NAME).trimEnd();
  }
  return text;
}
