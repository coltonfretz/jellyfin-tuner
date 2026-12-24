// What player.js asks of Fretzpod's api.js, answered with jellyfin-web's own sign-in.
const C = () => window.ApiClient;

// Just the token: Jellyfin fills in the rest from the sign-in it belongs to.
export const authHeader = () => `MediaBrowser Token="${C().accessToken()}"`;

function streamUrl(item, ps, bitrate, startSec, extra) {
  const p = {
    UserId: C().getCurrentUserId(), DeviceId: C().deviceId(), PlaySessionId: ps,
    MaxStreamingBitrate: bitrate, TranscodingProtocol: 'http', ...extra,
  };
  if (startSec > 0) p.StartTimeTicks = Math.floor(startSec * 1e7);
  return C().getUrl(`Audio/${item.Id}/universal`, p);
}
export const songStreamUrl = (item, ps, { container, codec, bitrate, startSec = 0 }) =>
  streamUrl(item, ps, bitrate, startSec, { Container: container, TranscodingContainer: container, AudioCodec: codec });
// Basic mode points an <audio> at the song, which can't send a header.
export const basicStreamUrl = (item, ps, { bitrate, startSec = 0 }) => streamUrl(item, ps, bitrate, startSec, {
  Container: 'mp3,aac,m4a|aac,m4b|aac,flac,wav', TranscodingContainer: 'mp3', AudioCodec: 'mp3', ApiKey: C().accessToken(),
});

export const artistOf = (x) => (x.Artists && x.Artists.length ? x.Artists.join(', ') : x.AlbumArtist) || '';
export const artUrl = (x, size) => (x.AlbumId && x.AlbumPrimaryImageTag
  ? C().getUrl(`Items/${x.AlbumId}/Images/Primary`, { tag: x.AlbumPrimaryImageTag, fillWidth: size, fillHeight: size, quality: 90 }) : '');
export const isStored = () => false;
export const sessionEnded = () => {};
