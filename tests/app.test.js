const { launchApp } = require('./helpers/harness');

let app;

async function boot(options) {
  if (app) app.close();
  app = await launchApp(options);
  return app;
}

const KICK_CHANNEL = {
  id: 90,
  user_id: 4242,
  chatroom: { id: 777 },
};

function stubKick(a, channel = KICK_CHANNEL) {
  a.fetch.route(url => url.includes('kick.com/api/v1/channels/'), () => channel);
  a.fetch.route('/kick-emotes', () => ({ data: [] }));
  a.fetch.route(url => url.includes('kick.com/api/v2/channels/'), () => ({ data: { messages: [] } }));
  a.fetch.route(url => url.includes('7tv.io'), () => ({ emotes: [] }));
}

function stubTwitchApis(a) {
  a.fetch.route(url => url.includes('helix/chat/badges'), () => ({ data: [] }));
  a.fetch.route(url => url.includes('helix/chat/emotes'), () => ({ data: [] }));
  a.fetch.route(url => url.includes('helix/users'), () => ({ data: [{ id: '1000', login: 'broadcaster', display_name: 'Broadcaster' }] }));
  a.fetch.route(url => url.includes('recent-messages.robotty.de'), () => ({ messages: [] }));
  a.fetch.route(url => url.includes('7tv.io') || url.includes('betterttv') || url.includes('frankerfacez'), () => ({ emotes: [] }));
}

// Drives a Twitch socket to the "joined" state.
async function joinTwitch(a, channel = 'somestreamer', { stub = true } = {}) {
  if (stub) stubTwitchApis(a);
  a.type('#ci-twitch', channel);
  a.click('#jb-twitch');
  const ws = a.ws.byUrl('irc-ws.chat.twitch.tv').pop();
  ws.open();
  ws.emit(`:tmi.twitch.tv 366 justinfan12345 #${channel} :End of /NAMES list\r\n`);
  await a.tick(2);
  return ws;
}

describe('app: startup', () => {
  it('shows the connect screen first and skips into chat', async () => {
    const a = await boot();
    assert(!a.$('#oauth-overlay').classList.contains('hidden'), 'connect screen should be visible');
    a.click('.skip-btn');
    assert(a.$('#oauth-overlay').classList.contains('hidden'));
    assert(!a.$('#main-app').classList.contains('hidden'));
  });

  it('skips the connect screen when a session is already stored', async () => {
    const a = await boot({
      storage: { twitch_access_token: 'stored-token' },
      routes: [['id.twitch.tv/oauth2/validate', () => ({ client_id: 'x' })]],
    });
    await a.tick(3);
    assert(a.$('#oauth-overlay').classList.contains('hidden'), 'stored session should skip the prompt');
  });

  it('loads the twitch client id from /config into the auth url', async () => {
    const a = await boot();
    assertIncludes(a.api().CFG.twitch.url, 'client_id=test-twitch-client');
    assertIncludes(a.api().CFG.twitch.url, 'moderator%3Amanage%3Abanned_users');
  });

  it('restores a stored kick session by refreshing the token', async () => {
    const a = await boot({
      storage: { kick_refresh_token: 'r1' },
      routes: [['/kick-refresh', () => ({ access_token: 'fresh', refresh_token: 'r2', expires_in: 3600 })]],
    });
    await a.tick(4);
    assertEqual(a.api().S.auth.kick, true);
    assertEqual(a.window.localStorage.getItem('kick_access_token'), 'fresh');
  });

  it('drops a stored kick session the proxy rejects', async () => {
    const a = await boot({
      storage: { kick_refresh_token: 'bad' },
      routes: [['/kick-refresh', () => ({ error: 'invalid_grant' })]],
    });
    await a.tick(4);
    assertEqual(a.api().S.auth.kick, false);
    assertEqual(a.window.localStorage.getItem('kick_refresh_token'), null);
  });

  it('has no unhandled page errors during startup', async () => {
    const a = await boot();
    assertEqual(a.consoleErrors.length, 0);
  });
});

describe('app: twitch channel', () => {
  it('joins and authenticates anonymously without connection chatter in the feed', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a, 'somestreamer');

    assertIncludes(ws.sent.join('\n'), 'CAP REQ :twitch.tv/tags twitch.tv/commands');
    assertIncludes(ws.sent.join('\n'), 'PASS oauth:justinfan12345');
    assertIncludes(ws.sent.join('\n'), 'JOIN #somestreamer');
    a.flush();
    assertNotIncludes(a.$('#feed').textContent, 'Connected to Twitch: somestreamer');
    assertEqual(a.$('#jb-twitch').textContent, 'Leave');
  });

  it('renders an incoming message with badges and emotes', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit('@badges=moderator/1;display-name=Mod;emotes=25:0-4;id=m1;user-id=7 :mod!mod@mod.tmi.twitch.tv PRIVMSG #somestreamer :Kappa hi\r\n');
    a.flush();
    const msg = a.$('#feed .msg[data-platform="twitch"]');
    assertEqual(msg.querySelector('.m-author').dataset.user, 'Mod');
    assertEqual(msg.dataset.msgId, 'm1');
    assertEqual(msg.querySelector('.chat-role-icon').getAttribute('aria-label'), 'MOD');
    assertEqual(msg.querySelector('.badge'), null);
    assertIncludes(msg.querySelector('.m-body').innerHTML, 'emoticons/v2/25');
  });

  it('does not swallow a message that merely contains a command name', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit(':bob!bob@bob.tmi.twitch.tv PRIVMSG #somestreamer :what does USERSTATE mean\r\n');
    a.flush();
    assertIncludes(a.$('#feed .msg .m-body').textContent, 'what does USERSTATE mean');
  });

  it('turns subs and raids into event rows, not chat messages', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit('@msg-id=resub;display-name=Sarah;msg-param-cumulative-months=12 :tmi.twitch.tv USERNOTICE #somestreamer :love this stream\r\n');
    a.flush();
    assertEqual(a.$$('#feed .msg').length, 0);
    assertIncludes(a.$('#feed .sys-msg.event').textContent, 'Sarah resubscribed (12 months)');
  });

  it('renders a shared watch streak with the viewer message and emotes exactly once', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit('@msg-id=viewermilestone;display-name=Mia;msg-param-category=watch-streak;msg-param-value=115;'
      + 'msg-param-copoReward=450;system-msg=Mia\\swatched\\s115\\sstreams;emotes=25:0-4 '
      + ':tmi.twitch.tv USERNOTICE #somestreamer :Kappa still here!\r\n');
    ws.emit('@msg-id=sharedchatnotice;source-msg-id=resub;display-name=Sam;msg-param-cumulative-months=12;'
      + 'msg-param-should-share-streak=1;msg-param-streak-months=4;msg-param-sub-plan=Prime '
      + ':tmi.twitch.tv USERNOTICE #somestreamer :Great stream!\r\n');
    ws.emit('@msg-id=new-event;system-msg=Alex\\scollected\\s8\\s<tokens> :tmi.twitch.tv USERNOTICE #somestreamer\r\n');
    a.flush();
    const rows = a.$$('#feed .sys-msg.event .sys-body');
    assertEqual(rows.length, 3);
    assertEqual(rows[0].textContent, 'Mia shared a watch streak of 115 streams (+450 channel points).  still here!');
    assertEqual(rows[0].querySelector('.sys-said .chat-emote').alt, 'Kappa');
    assertEqual(rows[1].textContent, 'Sam resubscribed (12 months, 4-month streak, Prime). Great stream!');
    assertEqual(rows[2].textContent, 'Alex collected 8 <tokens>');
    assert(!rows[2].querySelector('tokens'));
  });

  it('dims messages when a viewer is timed out', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit(':troll!troll@troll.tmi.twitch.tv PRIVMSG #somestreamer :spam spam\r\n');
    a.flush();
    ws.emit('@ban-duration=600 :tmi.twitch.tv CLEARCHAT #somestreamer :troll\r\n');
    a.flush();
    assertIncludes(a.$('#feed .msg').className, 'deleted');
    assertIncludes(a.$('#feed').textContent, 'troll was timed out for 600s');
  });

  it('deletes a single message on CLEARMSG', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit('@id=zap :bob!bob@bob.tmi.twitch.tv PRIVMSG #somestreamer :oops\r\n');
    a.flush();
    ws.emit('@target-msg-id=zap :tmi.twitch.tv CLEARMSG #somestreamer :oops\r\n');
    assertIncludes(a.$('#feed .msg').className, 'deleted');
  });

  it('reconnects with backoff after an unexpected drop', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    const before = a.ws.byUrl('irc-ws.chat.twitch.tv').length;
    ws.close();
    a.flush();
    assertNotIncludes(a.$('#feed').textContent, 'disconnected');
    assertNotIncludes(a.$('#feed').textContent, 'reconnecting in 2s');
    assertEqual(a.ws.byUrl('irc-ws.chat.twitch.tv').length, before, 'reconnect must be scheduled, not immediate');
  });

  it('does not announce a disconnect when the user leaves', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    a.click('#jb-twitch');
    a.flush();
    assertNotIncludes(a.$('#feed').textContent, 'disconnected');
    assertNotIncludes(a.$('#feed').textContent, 'Left Twitch channel');
    assertEqual(a.api().S.channels.twitch, null);
  });

  it('deduplicates history that also arrives live', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    const line = '@id=dup;display-name=Bob :bob!bob@bob.tmi.twitch.tv PRIVMSG #somestreamer :hello\r\n';
    ws.emit(line);
    ws.emit(line);
    a.flush();
    assertEqual(a.$$('#feed .msg').length, 1);
  });
});

describe('app: Twitch moderation notifications', () => {
  async function joinModeratedChannel({ subscriptionStatus = 202, browserSetup, asModerator = false } = {}) {
    const a = await boot({
      storage: { twitch_access_token: 'moderation-token' },
      routes: [
        ['/oauth2/validate', () => ({ client_id: 'test-twitch-client', scopes: [
          'channel:manage:moderators', 'channel:moderate', 'moderator:manage:automod',
        ] })],
        ['api.twitch.tv/helix/users', () => ({ data: [{ id: asModerator ? '2000' : '1000', login: 'signed-in' }] })],
        ['/eventsub/subscriptions', () => ({ status: subscriptionStatus, ok: subscriptionStatus === 202, json: async () => ({}) })],
      ],
      browserSetup,
    });
    await a.tick(3);
    stubTwitchApis(a);
    a.fetch.route('/helix/users?login=broadcaster', () => ({ data: [{ id: '1000' }] }));
    const irc = await joinTwitch(a, 'broadcaster', { stub: false });
    if(asModerator) {
      irc.emit('@room-id=1000 :tmi.twitch.tv ROOMSTATE #broadcaster\r\n');
      irc.emit('@mod=1 :tmi.twitch.tv USERSTATE #broadcaster\r\n');
    }
    const events = a.ws.byUrl('eventsub.wss.twitch.tv').pop();
    events.open();
    events.emit(JSON.stringify({ metadata: { message_type: 'session_welcome' }, payload: {
      session: { id: 'session-1', keepalive_timeout_seconds: 10 },
    } }));
    await a.tick(2);
    const notify = (type, id, fields) => events.emit(JSON.stringify({
      metadata: { message_type: 'notification', message_id: id },
      payload: { subscription: { type }, event: { broadcaster_user_id: '1000', ...fields } },
    }));
    return { a, irc, events, notify };
  }

  it('attributes a bot ban and merges it with the IRC notice in either arrival order', async () => {
    const { a, irc, notify } = await joinModeratedChannel();
    const types = a.fetch.callsTo('/eventsub/subscriptions').map(call => JSON.parse(call.options.body).type);
    assertEqual(types.join(','), 'channel.ban,automod.message.hold,automod.message.update');
    for(const [login, ircFirst] of [['spammer', true], ['second', false]]) {
      const time = Date.now();
      const clear = () => irc.emit(`@tmi-sent-ts=${time} :tmi.twitch.tv CLEARCHAT #broadcaster :${login}\r\n`);
      const ban = () => notify('channel.ban', login, {
        user_login: login, moderator_user_name: 'SpamBot', is_permanent: true,
        banned_at: new Date(time).toISOString(),
      });
      if(ircFirst) clear();
      ban();
      if(!ircFirst) clear();
      ban();
    }
    a.flush();
    assertEqual(a.$$('#feed .event').length, 2);
    assertIncludes(a.$('#feed').textContent, 'spammer was banned by SpamBot.');
    assertIncludes(a.$('#feed').textContent, 'second was banned by SpamBot.');
    notify('channel.ban', 'timeout', {
      user_login: 'third', moderator_user_login: 'timeoutbot', is_permanent: false,
      banned_at: '2026-12-04T00:00:00Z', ends_at: '2026-12-04T00:01:00Z',
    });
    a.flush();
    assertIncludes(a.$('#feed').textContent, 'third was timed out for 60s by timeoutbot.');
  });

  it('reviews holds using the signed-in moderator and removes holds reviewed elsewhere', async () => {
    const { a, events, notify } = await joinModeratedChannel();
    a.fetch.route('/moderation/automod/message', () => a.fetch.json({}, 204));
    const hold = (id) => notify('automod.message.hold', id, {
      message_id: id, user_id: 'viewer-id', user_name: 'Viewer', message: { text: '<img> held text' },
    });
    for(const [id, action, button] of [['one', 'ALLOW', 0], ['two', 'DENY', 1]]) {
      hold(id);
      assertIncludes(a.$('#twitch-automod').textContent, '<img> held text');
      assertEqual(a.$$('#twitch-automod img').length, 0);
      a.$$('#twitch-automod button')[button].click();
      await a.tick(2);
      const request = a.fetch.callsTo('/moderation/automod/message').at(-1);
      const body = JSON.parse(request.options.body);
      assertEqual(body.user_id, '1000');
      assertEqual(body.msg_id, id);
      assertEqual(body.action, action);
      assertEqual(a.$('#twitch-automod').hidden, true);
    }
    hold('three');
    notify('automod.message.update', 'review-three', { message_id: 'three', status: 'approved' });
    assertEqual(a.$('#twitch-automod').hidden, true);
    hold('four');
    a.click('#jb-twitch');
    assertEqual(events.readyState, 3);
    assertEqual(a.$('#twitch-automod').hidden, true);
  });

  it('keeps a failed review actionable and clears a hold Twitch no longer has', async () => {
    const { a, notify } = await joinModeratedChannel();
    notify('automod.message.hold', 'hold', {
      message_id: 'held', user_login: 'viewer', message: { text: 'held text' },
    });
    let rejectReview;
    a.fetch.route('/moderation/automod/message', () => new Promise((_, reject) => { rejectReview = reject; }));
    const button = a.$('#twitch-automod button');
    button.click();
    a.click('#twitch-automod button');
    assertEqual(a.fetch.callsTo('/moderation/automod/message').length, 1);
    rejectReview(new Error('offline'));
    await a.tick(2);
    assertIncludes(a.$('#twitch-automod').textContent, 'Try again');
    for(const message of ['Try later', null]) {
      a.fetch.route('/moderation/automod/message', () => a.fetch.json({ message }, 429));
      button.click();
      await a.tick(2);
      assertIncludes(a.$('#twitch-automod').textContent, message || '429');
    }
    a.fetch.route('/moderation/automod/message', () => ({
      status: 502, ok: false, json: async () => { throw new SyntaxError('Bad gateway'); },
    }));
    button.click();
    await a.tick(2);
    assertIncludes(a.$('#twitch-automod').textContent, '502');
    a.fetch.route('/moderation/automod/message', () => a.fetch.json({}, 400));
    a.$$('#twitch-automod button')[1].click();
    await a.tick(2);
    assertEqual(a.$('#twitch-automod').hidden, true);
    notify('automod.message.hold', 'hold-2', { message_id: 'held-2', user_login: 'viewer' });
    a.fetch.route('/moderation/automod/message', () => a.fetch.json({}, 404));
    a.$('#twitch-automod button').click();
    await a.tick(2);
    assertEqual(a.$('#twitch-automod').hidden, true);
  });

  it('lets channel moderators review holds without subscribing to broadcaster-only ban events', async () => {
    const { a, events, notify } = await joinModeratedChannel({ asModerator: true });
    assertEqual(a.fetch.callsTo('/eventsub/subscriptions').length, 2);
    notify('automod.message.hold', 'foreign', { broadcaster_user_id: 'elsewhere', message_id: 'foreign' });
    assertEqual(a.$('#twitch-automod').hidden, true);
    const event = { message_id: 'held', user_login: 'viewer' };
    notify('automod.message.hold', null, event);
    notify('automod.message.hold', 'duplicate-hold', event);
    assertEqual(a.$$('#twitch-automod article').length, 1);
    let complete;
    a.fetch.route('/moderation/automod/message', () => new Promise(resolve => { complete = resolve; }));
    a.$$('#twitch-automod button')[1].click();
    notify('automod.message.update', 'denied', { ...event, status: 'denied' });
    notify('automod.message.hold', 'late-hold', event);
    complete(a.fetch.json({}, 204));
    await a.tick(2);
    assertEqual(a.$('#twitch-automod').hidden, true);
    assertEqual(JSON.parse(a.fetch.callsTo('/moderation/automod/message')[0].options.body).user_id, '2000');
    for(let i = 0; i < 520; i++) notify('automod.message.update', `expired-${i}`, { message_id: `expired-${i}`, status: 'approved' });
    a.click('#btn-twitch');
    assertEqual(events.readyState, 3);
  });

  it('transfers moderation subscriptions on reconnect and retries an unexpected socket drop', async () => {
    const timers = new Map();
    const { a, irc, events, notify } = await joinModeratedChannel({
      browserSetup(window) {
        const schedule = window.setTimeout.bind(window);
        window.setTimeout = (callback, delay, ...args) => {
          const id = schedule(callback, delay, ...args);
          timers.set(delay, callback);
          return id;
        };
      },
    });
    const emit = (socket, message_type, payload) => socket.emit(JSON.stringify({ metadata: { message_type }, payload }));
    irc.close();
    timers.get(2000)();
    assertEqual(events.readyState, 1);
    events.emit('invalid JSON');
    events.emit('{}');
    emit(events, 'session_keepalive', {});
    const reconnect_url = 'wss://eventsub.wss.twitch.tv/ws?reconnect=test';
    emit(events, 'session_reconnect', { session: { reconnect_url } });
    a.ws.byUrl('reconnect=test').pop().close();
    emit(events, 'session_reconnect', { session: { reconnect_url } });
    const replacement = a.ws.byUrl('reconnect=test').pop();
    assertEqual(events.readyState, 1);
    notify('automod.message.hold', 'hold', { message_id: 'held', user_name: 'viewer' });
    replacement.open();
    emit(replacement, 'session_welcome', { session: { id: 'session-1' } });
    assertEqual(events.readyState, 3);
    emit(events, 'session_keepalive', {});
    assertEqual(a.fetch.callsTo('/eventsub/subscriptions').length, 3);
    emit(replacement, 'revocation', { subscription: { type: 'automod.message.hold' } });
    assertEqual(a.$('#twitch-automod').hidden, true);
    timers.get(31000)();
    assertEqual(replacement.readyState, 3);
    const WebSocket = a.window.WebSocket;
    a.window.WebSocket = class { constructor() { throw new Error('Network unavailable'); } };
    timers.get(5000)();
    a.window.WebSocket = WebSocket;
    timers.get(5000)();
    assertEqual(a.ws.byUrl('eventsub.wss.twitch.tv').length, 4);
    timers.get(30000)();
    assertEqual(a.ws.byUrl('eventsub.wss.twitch.tv').pop().readyState, 3);
    timers.get(5000)();
    const retry = a.ws.byUrl('eventsub.wss.twitch.tv').pop();
    const finishSubscriptions = [];
    a.fetch.route('/eventsub/subscriptions', () => new Promise(resolve => finishSubscriptions.push(resolve)));
    emit(retry, 'session_welcome', { session: { id: 'retry' } });
    emit(retry, 'session_reconnect', { session: { reconnect_url } });
    const next = a.ws.byUrl('reconnect=test').pop();
    a.click('#jb-twitch');
    finishSubscriptions.forEach(finish => finish(a.fetch.json({}, 202)));
    await a.tick(2);
    assertEqual(next.readyState, 3);
  });

  it('reports subscription authorization failures and falls back to IRC notices', async () => {
    const { a, irc, events } = await joinModeratedChannel({ subscriptionStatus: 403 });
    assertEqual(events.readyState, 3);
    irc.emit('@ban-duration=60 :tmi.twitch.tv CLEARCHAT #broadcaster :viewer\r\n');
    a.flush();
    assertIncludes(a.$('#feed').textContent, 'ban and timeout attribution unavailable');
    assertIncludes(a.$('#feed').textContent, 'some AutoMod notifications are unavailable');
    assertIncludes(a.$('#feed').textContent, 'viewer was timed out for 60s');
  });

  it('ignores a Twitch identity lookup that completes after disconnect', async () => {
    let finishIdentity;
    const a = await boot({
      storage: { twitch_access_token: 'old-token' },
      routes: [
        ['/oauth2/validate', () => ({ client_id: 'test-twitch-client', scopes: [] })],
        ['api.twitch.tv/helix/users', () => new Promise(resolve => { finishIdentity = resolve; })],
      ],
    });
    assertEqual(a.$('#twitch-eventsub-notice').hidden, false);
    a.click('#btn-twitch');
    finishIdentity({ data: [{ id: 'old-id', login: 'old-user' }] });
    await a.tick(2);
    assertEqual(a.api().S.twitchUserId, null);
  });
});

describe('app: kick channel', () => {
  it('joins, subscribes to the chatroom and renders messages', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubKick(a);
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(3);

    const ws = a.ws.byUrl('pusher.com').pop();
    assert(ws, 'expected a pusher socket');
    ws.emit(JSON.stringify({ event: 'pusher:connection_established', data: '{}' }));
    await a.tick(2);
    assertIncludes(ws.sent.join('\n'), 'chatrooms.777.v2');
    assertIncludes(ws.sent.join('\n'), 'channel.90');
    a.flush();
    assertNotIncludes(a.$('#feed').textContent, 'Connected to Kick: kickstreamer');
    assertEqual(a.api().S.kickBroadcasterId, 4242);

    ws.emit(JSON.stringify({
      event: 'App\\Events\\ChatMessageEvent',
      data: JSON.stringify({
        id: 'k1',
        content: 'hey [emote:5:kickHi]',
        sender: { id: 3, username: 'KickFan', identity: { badges: [{ type: 'moderator' }, { type: 'subscriber', image: { url: 'https://files.kick.com/badge.png' } }, { type: 'vip', image_url: 'http://invalid.test/badge.png' }, { type: 'verified', icon: { url: 'https://files.kick.com/verified.png' }, badge: { image_url: '', image: { url: '' } }, asset: { url: '' }, urls: { small: '', medium: '', large: '' } }] } },
      }),
    }));
    a.flush();
    const msg = a.$('#feed .msg[data-platform="kick"]');
    assertEqual(msg.querySelector('.m-author').dataset.user, 'KickFan');
    assertEqual([...msg.querySelectorAll('.kick-badge-img')].map(img=>img.getAttribute('src')), ['https://files.kick.com/badge.png','https://files.kick.com/verified.png']);
    assertEqual([...msg.querySelectorAll('.chat-role-icon')].map(icon=>icon.getAttribute('aria-label')), ['MOD','VIP']);
    assertEqual(msg.querySelector('.badge'), null);
    assertIncludes(msg.querySelector('.m-body').innerHTML, 'files.kick.com/emotes/5/fullsize');
  });

  it('turns kick platform events into event rows', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubKick(a);
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(3);
    const ws = a.ws.byUrl('pusher.com').pop();
    ws.emit(JSON.stringify({ event: 'pusher:connection_established', data: '{}' }));
    await a.tick(2);
    ws.emit(JSON.stringify({
      event: 'App\\Events\\GiftedSubscriptionsEvent',
      data: JSON.stringify({ gifter_username: 'Gifter', gifted_usernames: ['a', 'b', 'c'] }),
    }));
    a.flush();
    assertIncludes(a.$('#feed .sys-msg.event[data-platform="kick"]').textContent, 'Gifter gifted 3 subs');
  });

  it('answers pusher pings so the socket is not dropped', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubKick(a);
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(3);
    const ws = a.ws.byUrl('pusher.com').pop();
    ws.emit(JSON.stringify({ event: 'pusher:connection_established', data: '{}' }));
    await a.tick(1);
    ws.sent.length = 0;
    ws.emit(JSON.stringify({ event: 'pusher:ping', data: '{}' }));
    assertIncludes(ws.sent.join(''), 'pusher:pong');
  });

  it('reports a channel that cannot be found', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.fetch.route(url => url.includes('kick.com/api/v1/channels/'), () => a.fetch.json({ error: 'nope' }, 404));
    a.type('#ci-kick', 'ghost');
    a.click('#jb-kick');
    await a.tick(3);
    a.flush();
    assertIncludes(a.$('#feed').textContent, 'could not load channel');
  });
});

describe('app: youtube channel', () => {
  function stubYouTube(a, { messages = [], emotes = {} } = {}) {
    a.fetch.route('/youtube-resolve', () => ({ videoId: 'dQw4w9WgXcQ', channelName: 'Test Channel' }));
    a.fetch.route('/youtube-chat', () => ({
      messages, removals: [], continuation: 'NEXT', pollMs: 5000, ended: false,
      emotes, bootstrapped: true, title: 'Live now',
    }));
  }

  it('resolves a plain channel name and merges chat into the feed', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubYouTube(a, {
      messages: [{
        kind: 'message', id: 'y1', author: 'YT Viewer', authorChannelId: 'UC1',
        badges: [{ type: 'moderator', label: 'Moderator', iconUrl: 'https://www.gstatic.com/mod.png' }],
        runs: [{ type: 'text', text: 'hello from youtube' }],
        timestampUsec: '1700000000000000',
      }],
      emotes: { ':_cozy:': { url: 'https://yt3.ggpht.com/cozy.png', source: 'YouTube Channel' } },
    });

    a.type('#ci-youtube', 'somechannel');
    a.click('#jb-youtube');
    await a.tick(4);
    a.flush();

    const resolveCall = a.fetch.callsTo('/youtube-resolve')[0];
    assertIncludes(resolveCall.url, 'q=somechannel');
    assertNotIncludes(a.$('#feed').textContent, 'Connected to YouTube: somechannel');

    const msg = a.$('#feed .msg[data-platform="youtube"]');
    assertEqual(msg.querySelector('.m-author').dataset.user, 'YT Viewer');
    assertIncludes(msg.querySelector('.m-body').textContent, 'hello from youtube');
    assertEqual(msg.querySelector('.yt-badge-img').alt, 'Moderator');
    assertEqual(msg.querySelector('.badge'), null);
    assertEqual(a.api().S.nativeEmotes.youtube[':_cozy:'].url, 'https://yt3.ggpht.com/cozy.png');
  });

  it('keeps separate YouTube and YouTube Channel headings and restores them after unstarring', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubYouTube(a, { messages: [], emotes: {
      ':smile:': { url: 'https://yt3.ggpht.com/smile.png' },
      ':_cozy:': { url: 'https://yt3.ggpht.com/cozy.png', source: 'YouTube Channel' },
    } });
    a.type('#ci-youtube', 'somechannel');
    a.click('#jb-youtube');
    await a.tick(4);
    a.click('#emote-btn');
    const labels = () => a.$$('#emote-results .ac-header').map(o => o.textContent);
    assertEqual(labels(), ['YouTube (1)', 'YouTube Channel (1)']);
    a.click('#emote-results [aria-label="Favorite :_cozy:"]');
    assertEqual(labels(), ['Favorites (1)', 'YouTube (1)']);
    a.click('#emote-results [aria-label="Favorite :_cozy:"]');
    assertEqual(labels(), ['YouTube (1)', 'YouTube Channel (1)']);
    a.click('#emote-results img[alt=":_cozy:"]');
    assertEqual(a.$('#send-input').value, ':_cozy: ');
  });

  it('points the side panel at the resolved stream', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubYouTube(a);
    a.type('#ci-youtube', '@somechannel');
    a.click('#jb-youtube');
    await a.tick(4);
    const frame = a.$('#youtube-chat');
    assertEqual(frame.dataset.videoId, 'dQw4w9WgXcQ');
    assertIncludes(frame.getAttribute('src'), 'live_chat?v=dQw4w9WgXcQ');
    assert(!frame.classList.contains('hidden'));
  });

  it('accepts a pasted livestream URL without contacting the server', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubYouTube(a);
    a.type('#ci-youtube', 'https://www.youtube.com/watch?v=abcdefghijk');
    a.click('#jb-youtube');
    await a.tick(4);
    assertEqual(a.fetch.callsTo('/youtube-resolve').length, 0);
    assertEqual(a.$('#youtube-chat').dataset.videoId, 'abcdefghijk');
  });

  it('falls back to the Electron resolver when the server cannot resolve', async () => {
    const a = await boot({
      electronAPI: {
        resolveYouTubeChannel: async () => ({ videoId: 'zyxwvutsrqp', channelName: 'Hidden' }),
      },
    });
    a.click('.skip-btn');
    a.fetch.route('/youtube-resolve', () => a.fetch.json({ error: 'blocked' }, 404));
    a.fetch.route('/youtube-chat', () => ({ messages: [], continuation: '', pollMs: 5000, ended: true }));
    a.type('#ci-youtube', 'somechannel');
    a.click('#jb-youtube');
    await a.tick(5);
    assertEqual(a.$('#youtube-chat').dataset.videoId, 'zyxwvutsrqp');
  });

  it('explains itself when the channel is offline', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.fetch.route('/youtube-resolve', () => a.fetch.json({ error: 'not live right now' }, 404));
    a.type('#ci-youtube', 'offlinechannel');
    a.click('#jb-youtube');
    await a.tick(4);
    a.flush();
    assertIncludes(a.$('#feed').textContent, 'not live right now');
  });

  it('stops polling and clears the panel on leave', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubYouTube(a);
    a.type('#ci-youtube', 'somechannel');
    a.click('#jb-youtube');
    await a.tick(4);
    a.click('#jb-youtube');
    await a.tick(2);
    assertEqual(a.api().S.youtube.polling, false);
    assertEqual(a.api().S.channels.youtube, null);
    assert(a.$('#youtube-chat').classList.contains('hidden'));
  });

  it('marks deleted youtube messages', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.channels.youtube = 'somechannel';
    a.api().renderYouTubeMessage({ kind: 'message', id: 'y9', author: 'A', authorChannelId: 'UCbad', runs: [{ type: 'text', text: 'x' }] });
    a.flush();
    a.api().applyYouTubeRemoval({ id: 'y9' });
    assertIncludes(a.$('#feed .msg[data-platform="youtube"]').className, 'deleted');
  });
});

describe('app: multi-platform join', () => {
  it('joins every selected platform from one name', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubTwitchApis(a);
    stubKick(a);
    a.fetch.route('/youtube-resolve', () => ({ videoId: 'dQw4w9WgXcQ' }));
    a.fetch.route('/youtube-chat', () => ({ messages: [], continuation: 'N', pollMs: 5000 }));

    a.type('#ci-all', 'sameeverywhere');
    a.click('#mj-btn');
    await a.tick(4);

    assertEqual(a.api().S.channels.twitch, 'sameeverywhere');
    assertEqual(a.api().S.channels.kick, 'sameeverywhere');
    assertEqual(a.api().S.channels.youtube, 'sameeverywhere');
    assertEqual(a.$('#ci-twitch').value, 'sameeverywhere');
  });

  it('respects deselected platforms and remembers the choice', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubTwitchApis(a);
    a.click('#mjp-kick');
    a.click('#mjp-youtube');
    a.type('#ci-all', 'twitchonly');
    a.click('#mj-btn');
    await a.tick(3);

    assertEqual(a.api().S.channels.twitch, 'twitchonly');
    assertEqual(a.api().S.channels.kick, null);
    assertEqual(a.api().S.channels.youtube, null);
    assertEqual(JSON.parse(a.window.localStorage.getItem('multi_join_platforms_v1')), ['twitch']);
  });

  it('restores the saved platform selection on the next launch', async () => {
    const a = await boot({ storage: { multi_join_platforms_v1: JSON.stringify(['kick']) } });
    assert(!a.$('#mjp-twitch').classList.contains('on'));
    assert(a.$('#mjp-kick').classList.contains('on'));
  });

  it('does nothing without a name', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.click('#mj-btn');
    await a.tick(1);
    assertEqual(a.api().S.channels.twitch, null);
  });
});

describe('app: filters, targets and sending', () => {
  it('hides a platform when its filter chip is switched off', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().addMsg('twitch', 'tw', 'from twitch', {});
    a.api().addMsg('kick', 'ki', 'from kick', {});
    a.api().addEvent('kick', 'kick event');
    a.flush();

    a.click('#fc-kick');
    assertEqual(a.$$('#feed [data-platform="kick"].hide').length, 2);
    assertEqual(a.$$('#feed [data-platform="twitch"].hide').length, 0);

    a.click('#fc-all');
    assertEqual(a.$$('#feed .hide').length, 0);
  });

  it('refuses to hide the last visible platform', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.click('#fc-twitch');
    a.click('#fc-kick');
    a.click('#fc-youtube');
    assertEqual(a.api().S.filter.size, 1);
  });

  it('keeps youtube out of the shared send targets', async () => {
    const a = await boot();
    a.click('.skip-btn');
    assertEqual([...a.api().S.target].sort(), ['kick', 'twitch']);
    assertEqual(a.$('#tc-youtube'), null);
  });

  it('sends to every authenticated, joined and selected platform', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubTwitchApis(a);
    stubKick(a);

    const S = a.api().S;
    S.auth.twitch = true; S.tokens.twitch = 'tw-token'; S.twitchUserId = '55';
    S.auth.kick = true;   S.tokens.kick = 'ki-token';   S.kickBroadcasterId = 4242;
    S.channels.twitch = 'chan'; S.channels.kick = 'chan';
    S.twitchBroadcasterId = '1000'; S.twitchBroadcasterChannel = 'chan';

    let twitchBody = null;
    let kickBody = null;
    a.fetch.route('helix/chat/messages', (url, options) => { twitchBody = JSON.parse(options.body); return { data: [{ is_sent: true }] }; });
    a.fetch.route('/kick-send', (url, options) => { kickBody = JSON.parse(options.body); return { is_sent: true }; });

    a.window.document.getElementById('send-input').value = 'hello everyone';
    a.click('#send-btn');
    await a.tick(3);

    assertEqual(twitchBody.message, 'hello everyone');
    assertEqual(twitchBody.broadcaster_id, '1000');
    assertEqual(kickBody.text, 'hello everyone');
    assertEqual(a.$('#send-input').value, '');

    a.api().replyToUser('Alice', 'twitch', 'p1');
    a.$('#send-input').value = '@Alice hello';
    a.click('#send-btn');
    await a.tick(3);
    assertEqual(twitchBody.reply_parent_message_id, 'p1');
    assertEqual(twitchBody.message, 'hello');
    assertEqual(kickBody.text, '@Alice hello');
  });

  it('keeps incompatible drafts and explains why neither chat received them', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const S = a.api().S;
    S.auth.twitch = S.auth.kick = true;
    S.channels.twitch = S.channels.kick = 'chan';
    S.nativeEmotes.twitch.TwWave = {url:'tw.png'};
    S.thirdPartyEmotes.kick.KickWave = {url:'ki.png'};
    S.target.delete('kick');
    for(const draft of [' hello KickWave ', 'TwWave and KickWave']){
      a.type('#send-input', draft);
      a.click('#send-btn');
      assertEqual(a.$('#send-input').value, draft);
      assertIncludes(a.$('#toast').textContent, 'No selected chat supports');
      S.target.add('kick');
    }
  });

  it('explains that youtube messages go through the panel', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const S = a.api().S;
    S.auth.twitch = true; S.tokens.twitch = 't';
    S.channels.youtube = 'somechannel';
    a.window.document.getElementById('send-input').value = 'hi';
    a.click('#send-btn');
    await a.tick(1);
    assertIncludes(a.$('#toast').textContent, 'YouTube panel');
  });

  it('surfaces a twitch send error in the feed', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const S = a.api().S;
    S.auth.twitch = true; S.tokens.twitch = 't'; S.twitchUserId = '55';
    S.channels.twitch = 'chan'; S.twitchBroadcasterId = '1000'; S.twitchBroadcasterChannel = 'chan';
    a.fetch.route('helix/chat/messages', () => a.fetch.json({ message: 'too fast' }, 429));
    a.window.document.getElementById('send-input').value = 'hi';
    a.click('#send-btn');
    await a.tick(3);
    a.flush();
    assertIncludes(a.$('#feed').textContent, 'Twitch send error: too fast');
  });
});

describe('app: autocomplete and emote picker', () => {
  it('suggests emotes after two characters and completes with Tab', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.thirdPartyEmotes.twitch = {
      catJAM: { url: 'https://x/catjam.png', source: '7TV' },
      catKISS: { url: 'https://x/catkiss.png', source: '7TV' },
    };
    a.type('#send-input', ':cat');
    assert(a.$('#autocomplete-popup').classList.contains('visible'), 'popup should be open');
    assertEqual(a.$$('#autocomplete-popup .ac-item').length, 2);
    a.key('#send-input', 'Tab');
    assertEqual(a.$('#send-input').value, 'catJAM ');
  });

  it('suggests recent chatters after @', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().addMsg('twitch', 'SomeViewer', 'hi', {});
    a.flush();
    a.type('#send-input', '@some');
    assertEqual(a.$$('#autocomplete-popup .ac-item').length, 1);
    a.key('#send-input', 'Enter');
    assertEqual(a.$('#send-input').value, '@SomeViewer ');
  });

  it('opens the picker with every platform\'s emotes and filters them', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const S = a.api().S;
    S.nativeEmotes.twitch = { Kappa: { url: 'https://x/kappa.png', source: 'Twitch Global' } };
    S.nativeEmotes.kick = { kickHi: { url: 'https://x/kickhi.png', source: 'Kick Channel' } };
    S.nativeEmotes.youtube = { ':_cozy:': { url: 'https://x/cozy.png', source: 'YouTube Channel' } };
    S.thirdPartyEmotes.twitch = { catJAM: { url: 'https://x/catjam.png', source: '7TV' } };

    a.click('#emote-btn');
    assertEqual(a.$('#emote-count').textContent, '4');
    assertEqual(a.$$('#emote-results .emote-grid-item').length, 4);
    assertEqual(a.$$('#emote-results .ac-header').map(h => h.textContent),
      ['7TV (1)', 'Kick Channel (1)', 'Twitch Global (1)', 'YouTube Channel (1)']);

    a.type('#emote-search', 'cat');
    assertEqual(a.$$('#emote-results .emote-grid-item').length, 1);

    a.click('#emote-results .emote-grid-item');
    assertEqual(a.$('#send-input').value, 'catJAM ');
  });

  it('uses the v1.11.12 channel order, compact headings and name-only search', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const S = a.api().S;
    S.channels.twitch = 'home';
    const wave = { url: 'https://x/1.png', source: 'Twitch Sub' };
    S.nativeEmotes.twitch = {
      Hey: { ...wave, owner: 'Home' }, Bye: { ...wave, owner: 'Zed' },
      Hi: { ...wave, owner: 'Amy' }, Love: { ...wave, source: 'Twitch Bits' },
    };
    S.thirdPartyEmotes.twitch = { Fan: { ...wave, owner: 'Home', source: 'FFZ' } };
    a.click('#emote-btn');
    const labels = () => a.$$('#emote-results .ac-header').map(o => o.textContent);
    assertEqual(labels(), ['Amy · Twitch (1)', 'Home · Twitch (2)', 'Zed · Twitch (1)', 'Twitch Bits (1)']);
    assertEqual(a.$$('#emote-results img').map(e => e.alt), ['Hi','Hey','Fan','Bye','Love']);
    assertEqual(a.$('#emote-search').placeholder, 'Search emotes...');
    assert(!a.$('#emote-jump') && !a.$('.joined-label'));
    const popup = a.$('#autocomplete-popup');
    a.type('#emote-search', 'home');
    assertEqual(a.$('#emote-count').textContent, '0');
    a.type('#emote-search', 'bye');
    assertEqual(labels(), ['Zed · Twitch (1)']);
    a.key('#emote-search', 'ArrowDown');
    assert(popup.classList.contains('visible'));
    a.key('#emote-search', 'Escape');
    assert(!popup.classList.contains('visible'));
  });

  it('closes the picker on a second click and handles a refresh without the grid', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.nativeEmotes.twitch = { Wave: { url: 'https://x/wave.png', source: 'Twitch Global' } };
    a.click('#emote-btn');
    a.$('#emote-results').remove();
    a.$('#emote-count').remove();
    a.window.eval('renderEmotePickerBody()');
    assertEqual(a.window.eval('AC.items.length'), 1);
    a.click('#emote-btn');
    assert(!a.$('#autocomplete-popup').classList.contains('visible'));
  });

  it('requests follower emotes for the current room and ignores stale Twitch catalogs', async () => {
    const a = await boot();
    const S = a.api().S;
    S.tokens.twitch = 'token';
    S.twitchUserId = '55';
    S.twitchBroadcasterId = '42';
    S.channels.twitch = 'home';
    const requested = [];
    a.fetch.route('helix/chat/emotes/user', url => {
      const id = new URL(url).searchParams.get('broadcaster_id');
      requested.push(id);
      return { data: [
        { id: '100', name: 'Follow' + id, emote_type: 'follower', owner_id: id },
        { id: '101', name: 'Special', emote_type: 'hypetrain', owner_id: '0' },
        { id: '102', name: 'Basic', emote_type: 'smilies', owner_id: '0' },
      ] };
    });
    const stale = a.window.eval('fetchTwitchUserEmotes()');
    S.twitchBroadcasterId = '43';
    await stale;
    await a.window.eval('fetchTwitchUserEmotes()');
    assertEqual(requested, ['42', '43']);
    assert(!S.nativeEmotes.twitch.Follow42);
    assert(S.nativeEmotes.twitch.Follow43.selectable);
    assertEqual(S.nativeEmotes.twitch.Special.source, 'Twitch Unlocked');
    assertEqual(S.nativeEmotes.twitch.Basic.source, 'Twitch Global');
  });

  it('loads all Twitch pages and finds, favorites and inserts emotes past the display limit', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const S = a.api().S;
    S.auth.twitch = true;
    S.tokens.twitch = 't';
    S.twitchUserId = '55';
    S.nativeEmotes.twitch = {
      Global: { url: 'https://x/global.png', source: 'Twitch Global' },
      Locked: { url: 'https://x/locked.png', source: 'Twitch Sub', selectable: false },
    };
    a.click('#emote-btn');
    a.fetch.route('helix/chat/emotes/user', url => {
      const cursor = new URL(url).searchParams.get('after');
      if (cursor) {
        assertEqual(cursor, 'second+/=');
        return { data: [{ id: '999', name: 'LastWave', owner_id: '123' }] };
      }
      return {
        data: Array.from({ length: 250 }, (_, i) => ({ id: String(i + 1), name: `Wave${i}`, owner_id: '123' })),
        pagination: { cursor: 'second+/=' },
      };
    });
    a.fetch.route('helix/users?id=', () => { throw Error('owner lookup unavailable'); });
    await a.window.eval('fetchTwitchUserEmotes()');
    assertEqual(a.$('#emote-search').value, '');
    assertEqual(a.$('#emote-count').textContent, '252');
    assertEqual(a.$$('#emote-results .emote-grid-item').length, 251);
    assertEqual(a.$('#emote-results .ac-more').textContent, '+1 more — type to search');
    assert(!a.$('#emote-results img[alt="LastWave"]'));
    assert(!a.$('#emote-results img[alt="Locked"]'));
    a.type('#emote-search', 'lastwave');
    a.click('#emote-results [aria-label="Favorite LastWave"]');
    a.type('#emote-search', '');
    assertEqual(a.$('#emote-results .ac-header').textContent, 'Favorites (1)');
    assertEqual(a.$('#emote-results .emote-grid-item img').alt, 'LastWave');
    a.click('#emote-results .emote-grid-item');
    assertEqual(a.$('#send-input').value, 'LastWave ');
  });

  it('tells the user when no emotes are loaded yet', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.click('#emote-btn');
    assertIncludes(a.$('#toast').textContent, 'No emotes loaded yet');
  });

  it('closes on Escape', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.thirdPartyEmotes.twitch = { catJAM: { url: 'https://x/c.png', source: '7TV' } };
    a.type('#send-input', ':cat');
    a.key('#send-input', 'Escape');
    assert(!a.$('#autocomplete-popup').classList.contains('visible'));
  });
});

describe('app: user menu and moderation', () => {
  it('offers reply and details but no moderation without rights', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().addMsg('twitch', 'Someone', 'hi', { userId: '9' });
    a.flush();
    a.click('#feed .m-author');
    const labels = a.$$('#user-menu-actions .um-action').map(b => b.textContent);
    assertEqual(labels.length, 3);
    assertIncludes(labels.join('|'), 'Reply');
    assertNotIncludes(labels.join('|'), 'Ban');
  });

  it('offers moderation once the user is a moderator', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.auth.twitch = true;
    a.api().S.canModerate.twitch = true;
    a.api().addMsg('twitch', 'Someone', 'hi', { userId: '9' });
    a.flush();
    a.click('#feed .m-author');
    const labels = a.$$('#user-menu-actions .um-action').map(b => b.textContent).join('|');
    assertIncludes(labels, 'Ban');
    assertIncludes(labels, 'Timeout 60s');
  });

  it('fills the composer when replying', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().addMsg('kick', 'KickFan', 'hi', {});
    a.flush();
    a.click('#feed .m-author');
    const reply = a.$$('#user-menu-actions .um-action').find(b => b.textContent.includes('Reply'));
    reply.dispatchEvent(new a.window.MouseEvent('click', { bubbles: true }));
    assertEqual(a.$('#send-input').value, '@KickFan ');
  });

  it('grants moderation from the USERSTATE mod flag', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    assertEqual(a.api().S.canModerate.twitch, false);
    ws.emit('@mod=1;emote-sets=0 :tmi.twitch.tv USERSTATE #somestreamer\r\n');
    assertEqual(a.api().S.canModerate.twitch, true);
  });
});

describe('app: settings', () => {
  it('opens, persists changes and reloads them', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.click('#settings-btn');
    assert(!a.$('#settings-overlay').classList.contains('hidden'));

    a.change('#set-mention-sound', false);
    a.change('#set-nicknames', 'bobby');
    a.change('#set-max-messages', '250');

    const saved = JSON.parse(a.window.localStorage.getItem('friendly_chat_settings_v1'));
    assertEqual(saved.mentionSound, false);
    assertEqual(saved.extraNicknames, 'bobby');
    assertEqual(saved.maxMessages, 250);

    const b = await boot({ storage: { friendly_chat_settings_v1: JSON.stringify(saved) } });
    assertEqual(b.api().settings.mentionSound, false);
    assertEqual(b.$('#set-nicknames').value, '');
    b.click('#settings-btn');
    assertEqual(b.$('#set-nicknames').value, 'bobby');
  });

  it('clamps an out-of-range message limit', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.click('#settings-btn');
    a.change('#set-max-messages', '999999');
    assertEqual(a.api().settings.maxMessages, 5000);
    a.change('#set-max-messages', '1');
    assertEqual(a.api().settings.maxMessages, 200);
  });

  it('ignores a corrupt settings blob', async () => {
    const a = await boot({ storage: { friendly_chat_settings_v1: '{not json' } });
    assertEqual(a.api().settings.maxMessages, 500);
    assertEqual(a.api().settings.mentionSound, true);
  });
});

describe('app: mention alerts', () => {
  it('plays a sound and shows a notification when both are on', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.twitchUserLogin = 'bob';
    a.api().addMsg('twitch', 'someone', 'hey @bob', {});
    a.flush();
    assert(a.state.tones > 0, 'expected the chime to play');
    assertEqual(a.state.notifications.length, 1);
    assertIncludes(a.state.notifications[0].title, 'someone mentioned you on Twitch');
  });

  it('plays only the sound when notifications are off', async () => {
    const a = await boot({
      storage: { friendly_chat_settings_v1: JSON.stringify({ mentionSound: true, mentionNotify: false }) },
    });
    a.click('.skip-btn');
    a.api().S.twitchUserLogin = 'bob';
    a.api().addMsg('twitch', 'someone', 'hey @bob', {});
    assert(a.state.tones > 0);
    assertEqual(a.state.notifications.length, 0);
  });

  it('shows only the notification when the sound is off', async () => {
    const a = await boot({
      storage: { friendly_chat_settings_v1: JSON.stringify({ mentionSound: false, mentionNotify: true }) },
    });
    a.click('.skip-btn');
    a.api().S.twitchUserLogin = 'bob';
    a.api().addMsg('twitch', 'someone', 'hey @bob', {});
    assertEqual(a.state.tones, 0);
    assertEqual(a.state.notifications.length, 1);
  });

  it('stays silent when both are off', async () => {
    const a = await boot({
      storage: { friendly_chat_settings_v1: JSON.stringify({ mentionSound: false, mentionNotify: false }) },
    });
    a.click('.skip-btn');
    a.api().S.twitchUserLogin = 'bob';
    a.api().addMsg('twitch', 'someone', 'hey @bob', {});
    assertEqual(a.state.tones, 0);
    assertEqual(a.state.notifications.length, 0);
  });

  it('rate limits a burst of mentions', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.twitchUserLogin = 'bob';
    for (let i = 0; i < 25; i++) a.api().addMsg('twitch', 'spammer', `@bob ${i}`, {});
    assertEqual(a.state.notifications.length, 1, 'only one alert should fire in a burst');
  });

  it('does not alert while replaying channel history', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.twitchUserLogin = 'bob';
    a.api().addMsg('twitch', 'someone', 'hey @bob', { history: true });
    assertEqual(a.state.notifications.length, 0);
    assertEqual(a.state.tones, 0);
  });

  it('fires for youtube mentions too', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().settings.extraNicknames = 'bob';
    a.api().addMsg('youtube', 'YT Viewer', 'nice one bob', { runs: [{ type: 'text', text: 'nice one bob' }] });
    assertIncludes(a.state.notifications[0].title, 'mentioned you on YouTube');
  });
});

describe('app: preferences that persist', () => {
  const settingsKey = 'friendly_chat_settings_v1';
  const joinedKey = 'friendly_chat_last_channels_v1';
  const video = 'https://www.youtube.com/watch?v=AbCdEfGhIjK';

  it('opts in, remembers the channels still joined, and reconnects to all three on launch', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubTwitchApis(a);
    stubKick(a);
    a.fetch.route('/youtube-chat', () => ({ messages: [], continuation: '', ended: true }));
    await joinTwitch(a, 'oldchannel');
    assertEqual(a.window.localStorage.getItem(joinedKey), null);
    a.click('#settings-btn');
    const toggle = a.$('#set-rejoin-channels');
    assert(!toggle.checked);
    toggle.click();
    a.click('#settings-close');
    assertEqual(JSON.parse(a.window.localStorage.getItem(joinedKey)).twitch, 'oldchannel');
    a.click('#jb-twitch');
    assertEqual(JSON.parse(a.window.localStorage.getItem(joinedKey)).twitch, null);
    await joinTwitch(a, 'newchannel');
    a.type('#ci-kick', 'kickchannel');
    a.click('#jb-kick');
    a.type('#ci-youtube', video);
    a.click('#jb-youtube');
    await a.tick(3);
    const storage = {
      [settingsKey]: a.window.localStorage.getItem(settingsKey),
      [joinedKey]: a.window.localStorage.getItem(joinedKey),
    };
    const b = await boot({ storage, routes: [
      ['kick.com/api/v1/channels/', () => KICK_CHANNEL],
      ['/youtube-chat', () => ({ messages: [], continuation: '', ended: true })],
    ] });
    await b.tick(4);
    assertEqual(b.api().S.channels, { twitch: 'newchannel', kick: 'kickchannel', youtube: video });
    assertEqual(b.api().S.youtube.videoId, 'AbCdEfGhIjK');
    assert(b.$('#oauth-overlay').classList.contains('hidden'));
    assert(b.fetch.callsTo('kick.com/api/v1/channels/kickchannel').length);
    for(const platform of ['twitch','kick','youtube']) assertEqual(b.$('#jb-'+platform).textContent, 'Leave');
    b.click('#settings-btn');
    assert(b.$('#set-rejoin-channels').checked);
    b.$('#set-rejoin-channels').click();
    const c = await boot({ storage: { ...storage, [settingsKey]: b.window.localStorage.getItem(settingsKey) } });
    assertEqual(c.api().S.channels, { twitch: null, kick: null, youtube: null });
  });

  it('ignores empty, corrupt, and invalid saved channels and preserves channels already joined', async () => {
    const enabled = JSON.stringify({ rejoinChannels: true });
    for(const record of [undefined, 'broken JSON', '{"twitch":null,"kick":7,"youtube":" "}']) {
      const storage = { [settingsKey]: enabled };
      if(record !== undefined) storage[joinedKey] = record;
      const a = await boot({ storage });
      assertEqual(a.api().S.channels, { twitch: null, kick: null, youtube: null });
      assert(!a.$('#oauth-overlay').classList.contains('hidden'));
    }
    const a = await boot({storage:{[settingsKey]:enabled}});
    a.api().S.channels.twitch = 'current';
    a.window.localStorage.setItem(joinedKey, '{"twitch":"older"}');
    a.window.eval('restoreJoinedChannels()');
    assertEqual(a.api().S.channels.twitch,'current');
    a.window.eval("Storage.prototype.setItem = () => { throw Error('storage unavailable'); }");
    a.window.eval('saveJoinedChannels()');
  });

  it('reconnects Kick with the restored account after its identity arrives', async () => {
    let completeIdentity;
    const a = await boot({ storage: {
      [settingsKey]: JSON.stringify({ rejoinChannels: true }),
      [joinedKey]: '{"kick":"room"}',
      kick_refresh_token: 'refresh',
      kick_access_token: 'token',
      kick_token_expiry: String(Date.now() + 600000),
    }, routes: [
      ['api.kick.com/public/v1/users', () => new Promise(resolve => { completeIdentity = resolve; })],
      ['kick.com/api/v1/channels/room', () => KICK_CHANNEL],
    ] });
    assertEqual(a.api().S.channels.kick, 'room');
    assert(!a.api().S.canModerate.kick);
    completeIdentity({ data: [{ name: 'room' }] });
    await a.tick(4);
    assert(a.api().S.canModerate.kick);
    assertEqual(a.fetch.callsTo('kick.com/api/v1/channels/room').length, 2);
    a.fetch.route('api.kick.com/public/v1/users', () => ({ data: [{ name: 'stale' }] }));
    a.window.eval("fetchDisplayName('kick','old-token')");
    await a.tick(2);
    assertEqual(a.api().S.kickUserLogin, 'room');
  });

  it('saves and restores the font size', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.click('#fs-plus');
    a.click('#fs-plus');
    assertEqual(a.window.localStorage.getItem('chatFontSize'), '15');
    const b = await boot({ storage: { chatFontSize: '18' } });
    assertEqual(b.$('#fs-input').value, '18');
  });

  it('clamps the font size input', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.change('#fs-input', '99');
    assertEqual(a.$('#fs-input').value, '22');
    a.change('#fs-input', '2');
    assertEqual(a.$('#fs-input').value, '9');
  });

  it('saves the theme choice', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.change('#theme-select', 'light');
    assertEqual(a.window.localStorage.getItem('themeMode'), 'light');
    assertEqual(a.document.documentElement.dataset.theme, 'light');
  });

  it('checks chat spelling by default and persists the composer preference', async () => {
    const key = 'friendly_chat_settings_v1';
    const a = await boot();
    a.click('.skip-btn');
    assertEqual(a.$('#send-input').spellcheck, true);
    a.click('#settings-btn');
    assert(a.$('#set-spellcheck').checked);
    a.click('#set-spellcheck');
    assertEqual(a.$('#send-input').spellcheck, false);
    const b = await boot({storage:{[key]:a.window.localStorage.getItem(key)}});
    assertEqual(b.$('#send-input').spellcheck, false);
    b.click('.skip-btn');
    b.click('#settings-btn');
    assertEqual(b.$('#set-spellcheck').checked, false);
    b.click('#set-spellcheck');
    assertEqual(b.$('#send-input').spellcheck, true);
  });

  it('remembers recent channels per platform', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubTwitchApis(a);
    await joinTwitch(a, 'firstchannel');
    a.click('#jb-twitch');
    a.type('#ci-twitch', 'secondchannel');
    a.click('#jb-twitch');
    await a.tick(1);

    const menu = a.$('#list-twitch');
    assertEqual([...menu.querySelectorAll('.recent-open')].map(o => o.textContent), ['secondchannel', 'firstchannel']);
    assertEqual(menu.querySelectorAll('.recent-remove').length, 2);
    assert(a.$('#hist-kick').disabled);
  });

  it('removes individual recents and confirms clearing history without leaving chat', async () => {
    const key = 'recent_chat_channels_v1';
    const video = 'https://www.youtube.com/watch?v=AbCdEfGhIjK';
    const a = await boot({ storage: { [key]: JSON.stringify({
      twitch: ['first', { name: 'second' }], kick: ['first'], youtube: [video]
    }) } });
    a.click('.skip-btn');
    stubTwitchApis(a);
    const closed = [];
    for(const platform of ['twitch', 'youtube']) {
      a.$('#list-' + platform).hidePopover = () => closed.push(platform);
    }
    a.click('#hist-twitch');
    a.click('#list-twitch .recent-row:last-child .recent-open');
    await a.tick(2);
    const before = a.window.localStorage.getItem(key);
    const prompts = [];
    a.window.confirm = message => { prompts.push(message); return false; };
    a.click('#list-twitch .recent-remove');
    assertIncludes(prompts[0], 'second');
    assertEqual(a.window.localStorage.getItem(key), before);
    assertEqual(closed, ['twitch']);
    a.window.confirm = message => { prompts.push(message); return true; };
    a.click('#list-twitch .recent-remove');
    a.click('#list-youtube .recent-remove');
    assertIncludes(prompts[2], video);
    assertEqual(closed, ['twitch','twitch','youtube']);
    assertEqual(JSON.parse(a.window.localStorage.getItem(key)), {
      twitch: ['first'], kick: ['first'], youtube: []
    });
    assert(a.$('#hist-youtube').disabled);
    assertEqual(a.$('#list-twitch').children.length, 1);
    a.click('#settings-btn');
    a.window.confirm = () => false;
    a.click('#set-clear-recents');
    assert(a.window.localStorage.getItem(key));
    a.window.confirm = () => true;
    a.click('#set-clear-recents');
    assertEqual(a.window.localStorage.getItem(key), null);
    for(const p of ['twitch', 'kick', 'youtube']) assert(a.$('#hist-' + p).disabled);
    assertEqual(a.api().S.channels.twitch, 'second');
  });

  it('keeps a pasted youtube url intact in recents', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.fetch.route('/youtube-chat', () => ({ messages: [], continuation: '', ended: true }));
    a.type('#ci-youtube', 'https://www.youtube.com/watch?v=AbCdEfGhIjK');
    a.click('#jb-youtube');
    await a.tick(3);
    const options = [...a.$('#list-youtube').querySelectorAll('.recent-open')].map(o => o.textContent);
    assertIncludes(options.join('|'), 'AbCdEfGhIjK');
  });
});

process.on('exit', () => { if (app) app.close(); });

describe('app: emote loading from every source', () => {
  it('loads twitch global, channel, user, 7TV, BTTV and FFZ emotes on join', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const S = a.api().S;
    S.tokens.twitch = 'tw-token';
    S.auth.twitch = true;
    S.twitchUserId = '55';
    S.twitchUserLogin = 'me';

    a.fetch.route('helix/chat/emotes/global', () => ({ data: [{ id: '25', name: 'Kappa', emote_type: 'globals' }] }));
    a.fetch.route(url => url.includes('helix/chat/emotes?broadcaster_id'), () => ({ data: [{ id: '99', name: 'streamerLove', emote_type: 'subscriptions' }] }));
    a.fetch.route('helix/chat/emotes/user', () => ({ data: [{ id: '77', name: 'myPrimeEmote', emote_type: 'globals' }] }));
    a.fetch.route('helix/chat/emotes/set', () => ({ data: [{ id: '88', name: 'setEmote', emote_type: 'subscriptions' }] }));
    a.fetch.route('helix/chat/badges', () => ({ data: [] }));
    a.fetch.route('helix/users', () => ({ data: [{ id: '1000', login: 'somestreamer', display_name: 'Streamer' }] }));
    a.fetch.route('recent-messages.robotty.de', () => ({ messages: [] }));
    a.fetch.route('7tv.io/v3/emote-sets/global', () => ({ emotes: [{ name: 'catJAM', data: { host: { url: '//cdn.7tv.app/emote/1', files: [{ name: '2x.webp' }] } } }] }));
    a.fetch.route('7tv.io/v3/users/twitch', () => ({ emote_set: { emotes: [{ name: 'peepoHappy', data: { host: { url: '//cdn.7tv.app/emote/2', files: [{ name: '2x.webp' }] } } }] } }));
    a.fetch.route('betterttv.net/3/cached/emotes/global', () => [{ id: 'b1', code: 'monkaS' }]);
    a.fetch.route('betterttv.net/3/cached/users/twitch', () => ({ channelEmotes: [{ id: 'b2', code: 'chanBTTV' }], sharedEmotes: [{ id: 'b3', code: 'sharedBTTV' }] }));
    a.fetch.route('frankerfacez.com/v1/set/global', () => ({ sets: { 3: { emoticons: [{ name: 'ZreknarF', urls: { 1: '//cdn.frankerfacez.com/1', 2: '//cdn.frankerfacez.com/2' } }] } } }));
    a.fetch.route('frankerfacez.com/v1/room/id', () => ({ sets: { 9: { emoticons: [{ name: 'roomFFZ', urls: { 2: '//cdn.frankerfacez.com/9' } }] } } }));

    const ws = await joinTwitch(a, 'somestreamer', { stub: false });
    ws.emit('@mod=0;emote-sets=0,300374282 :tmi.twitch.tv USERSTATE #somestreamer\r\n');
    await a.tick(6);

    const native = S.nativeEmotes.twitch;
    const third = S.thirdPartyEmotes.twitch;
    assertEqual(native.Kappa.url, 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0');
    assert(native.streamerLove, 'channel emotes should load');
    assert(native.myPrimeEmote, 'user emotes should load');
    assert(native.setEmote, 'emote-set emotes should load');
    assertEqual(third.catJAM.url, 'https://cdn.7tv.app/emote/1/2x.webp');
    assert(third.peepoHappy, '7TV channel emotes should load');
    assertEqual(third.monkaS.url, 'https://cdn.betterttv.net/emote/b1/2x');
    assert(third.chanBTTV && third.sharedBTTV, 'BTTV channel + shared emotes should load');
    assertEqual(third.ZreknarF.url, 'https://cdn.frankerfacez.com/2');
    assert(third.roomFFZ, 'FFZ room emotes should load');
  });

  it('loads kick global, emoji and channel emotes through the electron bridge', async () => {
    const a = await boot({
      electronAPI: {
        fetchKickEmotes: async () => ([
          { id: 'emoji', name: 'Emoji', emotes: [{ id: 1, name: 'smile' }] },
          { id: 'Global', name: 'Global', emotes: [{ id: 2, name: 'kickGlobal' }] },
          { id: 42, slug: 'kickstreamer', emotes: [{ id: 3, name: 'streamerHype' }] },
        ]),
      },
    });
    a.click('.skip-btn');
    stubKick(a);
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(5);

    const native = a.api().S.nativeEmotes.kick;
    assertEqual(native.kickGlobal.source, 'Kick Global');
    assertEqual(native.smile.source, 'Kick Emoji');
    assertEqual(native.streamerHype.url, 'https://files.kick.com/emotes/3/fullsize');
    a.flush();
    assertNotIncludes(a.$('#feed').textContent, 'Loaded 3 Kick emotes');
  });

  it('falls back to the server proxy for kick emotes in browser mode', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubKick(a);
    a.fetch.route('/kick-emotes', () => ({ data: [{ id: 'Global', emotes: [{ id: 8, name: 'serverEmote' }] }] }));
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(5);
    assertEqual(a.api().S.nativeEmotes.kick.serverEmote.url, 'https://files.kick.com/emotes/8/fullsize');
  });

  it('collects kick emotes from live messages when no API is reachable', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubKick(a);
    a.fetch.route('/kick-emotes', () => a.fetch.json({ error: 'blocked' }, 403));
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(4);
    const ws = a.ws.byUrl('pusher.com').pop();
    ws.emit(JSON.stringify({ event: 'pusher:connection_established', data: '{}' }));
    await a.tick(2);
    ws.emit(JSON.stringify({
      event: 'App\\Events\\ChatMessageEvent',
      data: JSON.stringify({ id: 'k2', content: 'yo [emote:321:passiveEmote]', sender: { id: 1, username: 'Fan' } }),
    }));
    assertEqual(a.api().S.nativeEmotes.kick.passiveEmote.url, 'https://files.kick.com/emotes/321/fullsize');
  });

  it('loads 7TV emotes for a kick channel', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubKick(a);
    a.fetch.route('7tv.io/v3/users/kick', () => ({ emote_set: { emotes: [{ name: 'kick7tv', data: { host: { url: '//cdn.7tv.app/k1', files: [{ name: '2x.webp' }] } } }] } }));
    a.fetch.route('7tv.io/v3/emote-sets/global', () => ({ emotes: [] }));
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(5);
    assertEqual(a.api().S.thirdPartyEmotes.kick.kick7tv.url, 'https://cdn.7tv.app/k1/2x.webp');
  });

  it('does not lose already-loaded emotes when a second fetch runs', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.thirdPartyEmotes.twitch = { existing: { url: 'https://x/e.png', source: '7TV' } };
    a.fetch.route('7tv.io/v3/emote-sets/global', () => ({ emotes: [{ name: 'fresh', data: { host: { url: '//cdn.7tv.app/f', files: [{ name: '2x.webp' }] } } }] }));
    a.fetch.route(url => url.includes('betterttv') || url.includes('frankerfacez'), () => ({}));
    await a.window.eval(`fetchThirdPartyEmotes('twitch', 'chan', null)`);
    await a.tick(3);
    assert(a.api().S.thirdPartyEmotes.twitch.existing, 'existing emotes must survive');
    assert(a.api().S.thirdPartyEmotes.twitch.fresh, 'new emotes must be added');
  });

  it('survives every emote provider being unreachable', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.fetch.route(url => url.includes('7tv') || url.includes('betterttv') || url.includes('frankerfacez'),
      () => { throw new Error('offline'); });
    await a.window.eval(`fetchThirdPartyEmotes('twitch', 'chan', '55')`);
    await a.tick(3);
    assertEqual(a.consoleErrors.length, 0);
    assertEqual(Object.keys(a.api().S.thirdPartyEmotes.twitch).length, 0);
  });
});

describe('app: oauth callback handling', () => {
  it('accepts a twitch token posted back from the popup', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.fetch.route('helix/users', () => ({ data: [{ id: '55', login: 'me', display_name: 'Me' }] }));
    a.fetch.route(url => url.includes('helix/chat'), () => ({ data: [] }));

    a.window.open = () => ({ closed: false, close() {} });
    a.window.eval(`startOAuth('twitch')`);
    a.window.dispatchEvent(new a.window.MessageEvent('message', {
      origin: 'http://localhost:8080',
      data: { type: 'oauth_callback', platform: 'twitch', token: 'tok-123' },
    }));
    await a.tick(3);

    assertEqual(a.api().S.auth.twitch, true);
    assertEqual(a.window.localStorage.getItem('twitch_access_token'), 'tok-123');
    assertEqual(a.api().S.twitchUserLogin, 'me');
    assertEqual(a.$('#btn-twitch').textContent, 'Disconnect');
  });

  it('ignores a message from another origin', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.window.open = () => ({ closed: false, close() {} });
    a.window.eval(`startOAuth('twitch')`);
    a.window.dispatchEvent(new a.window.MessageEvent('message', {
      origin: 'https://evil.example',
      data: { type: 'oauth_callback', platform: 'twitch', token: 'stolen' },
    }));
    await a.tick(2);
    assertEqual(a.api().S.auth.twitch, false);
  });

  it('reports an auth failure without connecting', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.window.open = () => ({ closed: false, close() {} });
    a.window.eval(`startOAuth('twitch')`);
    a.window.dispatchEvent(new a.window.MessageEvent('message', {
      origin: 'http://localhost:8080',
      data: { type: 'oauth_callback', platform: 'twitch', token: null, error: 'access_denied' },
    }));
    await a.tick(2);
    assertEqual(a.api().S.auth.twitch, false);
    assertIncludes(a.$('#toast').textContent, 'access_denied');
    assertEqual(a.$('#btn-twitch').textContent, 'Connect');
  });

  it('builds the kick authorize url from the page origin, not a fixed port', async () => {
    const a = await boot();
    a.click('.skip-btn');
    let opened = '';
    a.window.open = (url) => { opened = url; return { closed: false, close() {} }; };
    await a.window.eval(`startKickOAuth()`);
    await a.tick(2);
    assertIncludes(opened, 'id.kick.com/oauth/authorize');
    assertIncludes(opened, encodeURIComponent('http://localhost:8080/friendly-chat.html'));
    assertIncludes(opened, 'code_challenge_method=S256');
    assert(a.window.localStorage.getItem('kick_verifier'), 'verifier must survive a full page redirect');
  });

  it('disconnects cleanly and clears stored tokens', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.auth.kick = true;
    a.window.localStorage.setItem('kick_refresh_token', 'r');
    a.window.eval(`disconnectPlatform('kick')`);
    assertEqual(a.api().S.auth.kick, false);
    assertEqual(a.window.localStorage.getItem('kick_refresh_token'), null);
    assertEqual(a.$('#st-kick').textContent, 'Not connected');
  });
});

describe('app: autocomplete edge cases', () => {
  it('switches from the picker to typed completion cleanly', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.thirdPartyEmotes.twitch = { catJAM: { url: 'https://x/c.png', source: '7TV' } };
    a.click('#emote-btn');
    assertEqual(a.$('#autocomplete-popup').dataset.mode, 'browse');
    a.type('#send-input', 'hi :cat');
    a.key('#send-input', 'Tab');
    assertEqual(a.$('#send-input').value, 'hi catJAM ');
  });

  it('keeps the picker search text when emotes arrive mid-browse', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.api().S.thirdPartyEmotes.twitch = { catJAM: { url: 'https://x/c.png', source: '7TV' } };
    a.click('#emote-btn');
    a.type('#emote-search', 'cat');
    a.api().S.nativeEmotes.kick = { catNAP: { url: 'https://x/n.png', source: 'Kick Channel' } };
    a.window.eval('refreshEmotePickerIfOpen()');
    assertEqual(a.$('#emote-search').value, 'cat');
    assertEqual(a.$$('#emote-results .emote-grid-item').length, 2);
  });
});

describe('app: youtube panel and feed stay in sync', () => {
  it('joining from the panel Load button also merges the chat', async () => {
    const a = await boot({
      routes: [
        ['/youtube-resolve', () => ({ videoId: 'dQw4w9WgXcQ' })],
        ['/youtube-chat', () => ({ messages: [], continuation: 'N', pollMs: 5000, bootstrapped: true })],
      ],
    });
    a.click('.skip-btn');
    a.click('#youtube-toggle');
    a.type('#youtube-url', 'panelchannel');
    a.click('#youtube-load');
    await a.tick(4);

    assertEqual(a.api().S.channels.youtube, 'panelchannel');
    assertEqual(a.$('#ci-youtube').value, 'panelchannel');
    assertEqual(a.$('#jb-youtube').textContent, 'Leave');
    assertEqual(a.$('#youtube-chat').dataset.videoId, 'dQw4w9WgXcQ');
    assert(a.api().S.youtube.polling, 'the merged feed should be polling');
  });

  it('joining from the channel row fills the panel input', async () => {
    const a = await boot({
      routes: [
        ['/youtube-resolve', () => ({ videoId: 'dQw4w9WgXcQ' })],
        ['/youtube-chat', () => ({ messages: [], continuation: 'N', pollMs: 5000 })],
      ],
    });
    a.click('.skip-btn');
    a.type('#ci-youtube', 'rowchannel');
    a.click('#jb-youtube');
    await a.tick(4);
    assertEqual(a.$('#youtube-url').value, 'rowchannel');
  });

  it('asks for input when the panel box is empty', async () => {
    const a = await boot();
    a.click('.skip-btn');
    a.click('#youtube-load');
    await a.tick(1);
    assertIncludes(a.$('#toast').textContent, 'Enter a YouTube channel name');
    assertEqual(a.api().S.channels.youtube, null);
  });
});

describe('app: kick emotes are available without being posted', () => {
  const KICK_EMOTE_PAYLOAD = [
    { id: 'emoji', name: 'Emoji', emotes: [{ id: 1, name: 'kickSmile' }] },
    { id: 'Global', name: 'Global', emotes: [{ id: 2, name: 'kickGlobal' }] },
    { id: 42, slug: 'kickstreamer', emotes: [
      { id: 3, name: 'streamerHype', subscribers_only: true },
      { id: 4, name: 'streamerLove', subscribers_only: true },
    ] },
  ];

  it('fills the emote picker on join, before anyone posts an emote', async () => {
    const a = await boot({ electronAPI: { fetchKickEmotes: async () => KICK_EMOTE_PAYLOAD } });
    a.click('.skip-btn');
    stubKick(a, { ...KICK_CHANNEL, is_subscribed: true });
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(5);

    // No chat message has arrived at all at this point.
    assertEqual(a.$$('#feed .msg').length, 0);

    a.click('#emote-btn');
    // From the image's alt: the cell carries no title any more, because the
    // hover preview names the emote at a size worth looking at.
    const names = a.$$('#emote-results .emote-grid-item img').map(el => el.getAttribute('alt')).sort();
    assertEqual(names, ['kickGlobal', 'kickSmile', 'streamerHype', 'streamerLove']);
    assertIncludes(a.$('#emote-results').textContent, 'kickstreamer · Kick (2)');
    assertIncludes(a.$('#emote-results').textContent, 'Kick Global (1)');
    assertIncludes(a.$('#emote-results').textContent, 'Kick Emoji (1)');
  });

  it('makes subscriber emotes completable by name right away', async () => {
    const a = await boot({ electronAPI: { fetchKickEmotes: async () => KICK_EMOTE_PAYLOAD } });
    a.click('.skip-btn');
    stubKick(a, { ...KICK_CHANNEL, is_subscribed: true });
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(5);

    a.type('#send-input', ':streamer');
    assertEqual(a.$$('#autocomplete-popup .ac-item').length, 2);
    a.key('#send-input', 'Tab');
    assertEqual(a.$('#send-input').value, 'streamerHype ');
  });

  it('retries once when Kick blocks the first request', async () => {
    let calls = 0;
    const a = await boot({
      electronAPI: {
        fetchKickEmotes: async () => { calls++; return calls === 1 ? null : KICK_EMOTE_PAYLOAD; },
      },
    });
    a.click('.skip-btn');
    stubKick(a);
    a.fetch.route('/kick-emotes', () => a.fetch.json({ error: 'blocked' }, 403));
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.wait(1400);
    assert(calls >= 2, `expected a retry, saw ${calls} attempt(s)`);
    assert(a.api().S.nativeEmotes.kick.kickGlobal, 'the retry should have loaded emotes');
  });

  it('restores global emotes at startup with no channel joined', async () => {
    const first = await boot({ electronAPI: { fetchKickEmotes: async () => KICK_EMOTE_PAYLOAD } });
    first.click('.skip-btn');
    stubKick(first);
    first.type('#ci-kick', 'kickstreamer');
    first.click('#jb-kick');
    await first.tick(5);
    const stored = first.window.localStorage.getItem('kick_emotes_cache_v2');
    assert(stored, 'emotes should have been cached');

    // A fresh launch: nothing joined, no network.
    const b = await boot({ storage: { kick_emotes_cache_v2: stored } });
    b.click('.skip-btn');
    assertEqual(b.api().S.channels.kick, null);
    assert(b.api().S.nativeEmotes.kick.kickGlobal, 'global emotes should be back');
    assert(b.api().S.nativeEmotes.kick.kickSmile, 'emoji should be back');
    assert(!b.api().S.nativeEmotes.kick.streamerHype, 'channel emotes must not leak between channels');

    assert(!b.$('#emote-btn').disabled, 'the picker must be reachable');
    b.click('#emote-btn');
    assertEqual(b.$('#emote-count').textContent, '2');
  });

  it('keeps channel emotes separated per channel in the cache', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const S = a.api().S;
    S.nativeEmotes.kick = {
      kickGlobal: { url: 'https://x/g.png', source: 'Kick Global' },
      aOnly: { url: 'https://x/a.png', source: 'Kick Channel' },
    };
    a.window.eval(`cacheKickEmotes('channel-a')`);
    S.nativeEmotes.kick = {
      kickGlobal: { url: 'https://x/g.png', source: 'Kick Global' },
      bOnly: { url: 'https://x/b.png', source: 'Kick Channel' },
    };
    a.window.eval(`cacheKickEmotes('channel-b')`);

    const cache = JSON.parse(a.window.localStorage.getItem('kick_emotes_cache_v2'));
    assertEqual(Object.keys(cache.global.emotes), ['kickGlobal']);
    assertEqual(Object.keys(cache.channels['channel-a'].emotes), ['aOnly']);
    assertEqual(Object.keys(cache.channels['channel-b'].emotes), ['bOnly']);
  });

  it('does not file passively collected emotes as global', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubKick(a);
    a.fetch.route('/kick-emotes', () => a.fetch.json({ error: 'blocked' }, 403));
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.tick(4);
    const ws = a.ws.byUrl('pusher.com').pop();
    ws.emit(JSON.stringify({ event: 'pusher:connection_established', data: '{}' }));
    await a.tick(2);
    ws.emit(JSON.stringify({
      event: 'App\\Events\\ChatMessageEvent',
      data: JSON.stringify({ id: 'k3', content: 'hi [emote:900:seenInChat]', sender: { id: 1, username: 'Fan' } }),
    }));
    assertEqual(a.api().S.nativeEmotes.kick.seenInChat.source, 'Kick Channel');
    const cache = JSON.parse(a.window.localStorage.getItem('kick_emotes_cache_v2'));
    assertEqual(cache.global, null);
    assert(cache.channels.kickstreamer.emotes.seenInChat, 'it belongs to this channel only');
  });

  it('warms the cache from the most recent channel when globals expired', async () => {
    let asked = null;
    const a = await boot({
      storage: {
        recent_chat_channels_v1: JSON.stringify({ kick: [{ name: 'lastchannel', lastOpened: Date.now() }] }),
      },
      electronAPI: {
        fetchKickEmotes: async (channel) => { asked = channel; return KICK_EMOTE_PAYLOAD; },
      },
    });
    await a.tick(4);
    assertEqual(asked, 'lastchannel');
    assert(a.api().S.nativeEmotes.kick.kickGlobal, 'globals should be warmed in the background');
  });

  it('keeps an emote catalog failure out of the feed while chat stays joined', async () => {
    const a = await boot();
    a.click('.skip-btn');
    stubKick(a);
    a.fetch.route('/kick-emotes', () => a.fetch.json({ error: 'blocked' }, 403));
    a.type('#ci-kick', 'kickstreamer');
    a.click('#jb-kick');
    await a.wait(3600);
    a.flush();
    assertNotIncludes(a.$('#feed').textContent, 'could not load the channel emote list');
    assertEqual(a.api().S.channels.kick, 'kickstreamer');
  });
});

describe('app: version display', () => {
  it('shows the version from /config in the top bar and settings', async () => {
    const a = await boot({
      config: { twitch: { client_id: 'x' }, kick: { client_id: 'y' }, has_kick: true, version: '9.9.9' },
    });
    await a.tick(2);
    assertEqual(a.$('#app-version').textContent, 'v9.9.9');
    a.click('.skip-btn');
    a.click('#settings-btn');
    assertEqual(a.$('#settings-version').textContent, 'Friendly Chat v9.9.9');
  });

  it('hides the badge when the server does not report a version', async () => {
    const a = await boot({
      config: { twitch: { client_id: 'x' }, kick: { client_id: 'y' }, has_kick: true },
    });
    await a.tick(2);
    assertEqual(a.$('#app-version').textContent, '');
  });
});

describe('app: update notification', () => {
  const UPDATE = {
    available: true,
    currentVersion: '1.4.0',
    latestVersion: '1.5.0',
    name: 'v1.5.0',
    notes: 'Faster emotes.\nBetter YouTube.',
    releaseUrl: 'https://github.com/JRBlaze/FriendlyChat/releases/tag/v1.5.0',
    asset: { name: 'Setup.exe', url: 'https://github.com/JRBlaze/FriendlyChat/releases/download/v1.5.0/Setup.exe', size: 2048 },
  };

  function electronUpdateAPI(overrides = {}) {
    return {
      getUpdateEnvironment: async () => ({ platform: 'win32', arch: 'x64', version: '1.4.0' }),
      downloadUpdate: async () => ({ path: '/tmp/friendly-chat-updates/Setup.exe', size: 2048 }),
      installUpdate: async () => ({ opened: 'installer', quitting: true }),
      onUpdateProgress: () => () => {},
      ...overrides,
    };
  }

  it('shows a banner when a newer release exists', async () => {
    const a = await boot({
      config: { twitch: { client_id: 'x' }, kick: { client_id: 'y' }, version: '1.4.0' },
      routes: [['/update-check', () => UPDATE]],
      electronAPI: electronUpdateAPI(),
    });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    assert(!a.$('#update-banner').classList.contains('hidden'), 'banner should be visible');
    assertIncludes(a.$('#update-title').textContent, 'Friendly Chat 1.5.0');
    assertIncludes(a.$('#update-title').textContent, 'you have 1.4.0');
    assertEqual(a.$('#update-action').textContent, 'Download & install');
  });

  it('stays quiet when the app is current', async () => {
    const a = await boot({
      routes: [['/update-check', () => ({ available: false, currentVersion: '1.4.0', latestVersion: '1.4.0' })]],
    });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    assert(a.$('#update-banner').classList.contains('hidden'));
  });

  it('sends the running version, platform and arch to the server', async () => {
    const a = await boot({
      config: { twitch: { client_id: 'x' }, kick: { client_id: 'y' }, version: '1.4.0' },
      routes: [['/update-check', () => ({ available: false })]],
      electronAPI: electronUpdateAPI(),
    });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    const call = a.fetch.callsTo('/update-check')[0];
    assertIncludes(call.url, 'current=1.4.0');
    assertIncludes(call.url, 'platform=win32');
    assertIncludes(call.url, 'arch=x64');
  });

  it('shows release notes on demand', async () => {
    const a = await boot({ routes: [['/update-check', () => UPDATE]], electronAPI: electronUpdateAPI() });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    assert(!a.$('#update-notes').classList.contains('open'));
    a.click('#update-notes-toggle');
    assert(a.$('#update-notes').classList.contains('open'));
    assertIncludes(a.$('#update-notes').textContent, 'Faster emotes.');
    assertEqual(a.$('#update-notes-toggle').textContent, 'Hide notes');
  });

  it('downloads and hands the installer to the OS', async () => {
    let downloadedAsset = null;
    let installedPath = '';
    const a = await boot({
      routes: [['/update-check', () => UPDATE]],
      electronAPI: electronUpdateAPI({
        downloadUpdate: async (asset) => { downloadedAsset = asset; return { path: '/tmp/friendly-chat-updates/Setup.exe', size: 2048 }; },
        installUpdate: async (p) => { installedPath = p; return { opened: 'installer', quitting: true }; },
      }),
    });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    await a.api().startUpdateDownload();

    assertEqual(downloadedAsset.url, UPDATE.asset.url);
    assertEqual(installedPath, '/tmp/friendly-chat-updates/Setup.exe');
    a.flush();
    assertIncludes(a.$('#feed').textContent, 'Installer started');
  });

  it('reports a failed download instead of hanging', async () => {
    const a = await boot({
      routes: [['/update-check', () => UPDATE]],
      electronAPI: electronUpdateAPI({ downloadUpdate: async () => ({ error: 'network died' }) }),
    });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    await a.api().startUpdateDownload();
    a.flush();
    assertIncludes(a.$('#feed').textContent, 'Update download failed: network died');
    assertEqual(a.$('#update-action').textContent, 'Retry download');
    assertEqual(a.$('#update-action').disabled, false);
  });

  it('offers the release page when there is no build for this platform', async () => {
    let openedUrl = '';
    const a = await boot({
      routes: [['/update-check', () => ({ ...UPDATE, asset: null, reason: 'no-asset-for-platform' })]],
      electronAPI: electronUpdateAPI(),
    });
    a.click('.skip-btn');
    a.window.open = (url) => { openedUrl = url; return null; };
    await a.api().checkForUpdate();
    assertEqual(a.$('#update-action').textContent, 'Open release page');
    await a.api().startUpdateDownload();
    assertIncludes(openedUrl, '/releases/tag/v1.5.0');
  });

  it('links to the release page in a plain browser', async () => {
    let openedUrl = '';
    const a = await boot({ routes: [['/update-check', () => UPDATE]] });
    a.click('.skip-btn');
    a.window.open = (url) => { openedUrl = url; return null; };
    await a.api().checkForUpdate();
    assertEqual(a.$('#update-action').textContent, 'Open release page');
    await a.api().startUpdateDownload();
    assertIncludes(openedUrl, '/releases/tag/v1.5.0');
  });

  it('remembers a skipped version and stops nagging', async () => {
    const a = await boot({ routes: [['/update-check', () => UPDATE]], electronAPI: electronUpdateAPI() });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    a.click('#update-skip');
    assert(a.$('#update-banner').classList.contains('hidden'));
    assertEqual(a.api().settings.skippedVersion, '1.5.0');

    // A later automatic check must not bring it back.
    await a.api().checkForUpdate();
    assert(a.$('#update-banner').classList.contains('hidden'), 'a skipped version must stay hidden');
  });

  it('an explicit check overrides a skipped version', async () => {
    const a = await boot({
      storage: { friendly_chat_settings_v1: JSON.stringify({ skippedVersion: '1.5.0' }) },
      routes: [['/update-check', () => UPDATE]],
      electronAPI: electronUpdateAPI(),
    });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    assert(a.$('#update-banner').classList.contains('hidden'));
    await a.api().checkForUpdate({ manual: true });
    assert(!a.$('#update-banner').classList.contains('hidden'));
  });

  it('Later hides the banner without skipping the version', async () => {
    const a = await boot({ routes: [['/update-check', () => UPDATE]], electronAPI: electronUpdateAPI() });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    a.click('#update-later');
    assert(a.$('#update-banner').classList.contains('hidden'));
    assertEqual(a.api().settings.skippedVersion, '');
  });

  it('surfaces a check failure in settings without breaking the app', async () => {
    const a = await boot({
      routes: [['/update-check', () => a.fetch.json({ error: 'GitHub rate limit reached' }, 502)]],
    });
    a.click('.skip-btn');
    const result = await a.api().checkForUpdate({ manual: true });
    assertIncludes(result.error, 'rate limit');
    assert(a.$('#update-banner').classList.contains('hidden'));
    assertEqual(a.consoleErrors.length, 0);
  });

  it('honours the auto-check toggle', async () => {
    const a = await boot({ routes: [['/update-check', () => UPDATE]] });
    a.click('.skip-btn');
    a.click('#settings-btn');
    a.change('#set-auto-update', false);
    assertEqual(a.api().settings.autoUpdateCheck, false);
    assertEqual(JSON.parse(a.window.localStorage.getItem('friendly_chat_settings_v1')).autoUpdateCheck, false);
  });

  it('opts into automatic updates and shows release notes after the new version starts', async () => {
    const key='friendly_chat_pending_auto_update';
    const calls=[];
    const a=await boot({
      config:{version:'1.4.0'},
      routes:[['/update-check',()=>UPDATE]],
      electronAPI:electronUpdateAPI({
        automaticUpdatesSupported:async()=>true,
        prepareAutomaticUpdate:async()=>({ready:true}),
        installAutomaticUpdate:async version=>{ calls.push(version); return {installing:true}; },
      }),
    });
    assertEqual(a.api().settings.autoInstallUpdates,false);
    a.click('.skip-btn');
    a.click('#settings-btn');
    await a.tick();
    assert(!a.$('#set-auto-install').disabled);
    a.change('#set-auto-install',true);
    await a.tick(5);
    assertEqual(calls,['1.5.0']);
    assert(a.$('#update-banner').classList.contains('hidden'));
    assert(a.$('#installed-update-banner').classList.contains('hidden'));
    await a.api().checkForUpdate();
    assertEqual(calls,['1.5.0']);
    const pending=a.window.localStorage.getItem(key);
    a.change('#set-auto-install',false);
    assertEqual(JSON.parse(a.window.localStorage.getItem('friendly_chat_settings_v1')).autoInstallUpdates,false);
    const b=await boot({config:{version:'1.5.0'},storage:{[key]:pending}});
    assertIncludes(b.$('#installed-update-title').textContent,'1.5.0');
    assertEqual(b.$('#installed-update-notes').textContent,UPDATE.notes);
    assertEqual(b.window.localStorage.getItem(key),null);
    b.click('#installed-update-dismiss');
    assert(b.$('#installed-update-banner').classList.contains('hidden'));
  });

  it('handles unavailable installation, failed updates, and old pending notes', async () => {
    const key='friendly_chat_pending_auto_update';
    let supported=false;
    let response=UPDATE;
    const a=await boot({
      config:{version:'1.4.0'},
      storage:{[key]:'bad JSON',friendly_chat_settings_v1:JSON.stringify({autoInstallUpdates:true})},
      routes:[['/update-check',()=>response]],
      electronAPI:electronUpdateAPI({
        automaticUpdatesSupported:async()=>supported,
        prepareAutomaticUpdate:async()=>({ready:false,error:'Checksum mismatch'}),
      }),
    });
    a.click('.skip-btn');
    a.click('#settings-btn');
    await a.tick();
    assert(a.$('#set-auto-install').disabled);
    await a.api().checkForUpdate();
    assert(!a.$('#update-banner').classList.contains('hidden'));
    supported=true;
    await a.api().checkForUpdate();
    assertEqual(a.window.localStorage.getItem(key),null);
    a.flush();
    assertIncludes(a.$('#feed').textContent,'Checksum mismatch');
    response={...UPDATE,asset:null};
    await a.api().checkForUpdate();
    assert(!a.$('#update-banner').classList.contains('hidden'));
    a.window.localStorage.setItem(key,JSON.stringify({version:'1.5.0'}));
    a.api().setAppVersion('1.4.0');
    assert(a.$('#installed-update-banner').classList.contains('hidden'));
    a.api().setAppVersion('1.5.0');
    assertIncludes(a.$('#installed-update-notes').textContent,'No release notes');
  });

  it('downloads while a draft is open and waits for an empty, idle composer', async () => {
    const waiting=[];
    const applied=[];
    let time=5000;
    let prepares=0;
    const a=await boot({
      routes:[['/update-check',()=>UPDATE]],
      storage:{friendly_chat_settings_v1:JSON.stringify({autoInstallUpdates:true})},
      electronAPI:electronUpdateAPI({
        automaticUpdatesSupported:async()=>true,
        prepareAutomaticUpdate:async()=>{ prepares++; return {ready:true}; },
        installAutomaticUpdate:async(_version,apply)=>{
          applied.push(apply);
          return apply?{error:'installer failed'}:{cancelled:true};
        },
      }),
      browserSetup(window) {
        window.Date.now=()=>time;
        const schedule=window.setTimeout;
        window.setTimeout=(fn,ms,...args)=>ms===500 ? waiting.push(fn) : schedule(fn,ms,...args);
      },
    });
    a.type('#send-input','unsent draft');
    const check=a.api().checkForUpdate();
    await a.tick(3);
    assertEqual(prepares,1);
    assertEqual(applied,[]);
    a.type('#send-input','');
    waiting.shift()();
    await a.tick(2);
    assertEqual(applied,[]);
    time+=3000;
    waiting.shift()();
    await check;
    assertEqual(applied,[true]);
    assertEqual(a.$('#send-input').readOnly,false);
    a.type('#send-input','another draft');
    const cancelled=a.api().checkForUpdate();
    await a.tick(3);
    a.change('#set-auto-install',false);
    waiting.shift()();
    await cancelled;
    assertEqual(applied,[true,false]);
  });

  it('checks for updates on schedule when automatic installation is on', async () => {
    let startup, scheduled;
    const a=await boot({
      storage:{friendly_chat_settings_v1:JSON.stringify({autoUpdateCheck:false,autoInstallUpdates:true})},
      routes:[['/update-check',()=>UPDATE]],
      browserSetup(window) {
        const {setTimeout,setInterval}=window;
        window.setTimeout=(fn,ms,...args)=>{
          if(ms===8000) { startup=fn; return 0; }
          return setTimeout(fn,ms,...args);
        };
        window.setInterval=(fn,ms,...args)=>{
          if(ms===21600000) { scheduled=fn; return 0; }
          return setInterval(fn,ms,...args);
        };
      },
    });
    startup();
    await a.tick(3);
    assertEqual(a.fetch.callsTo('/update-check').length,1);
    assert(!a.$('#update-banner').classList.contains('hidden'));
    a.api().settings.autoInstallUpdates=false;
    scheduled();
    await a.tick(2);
    assertEqual(a.fetch.callsTo('/update-check').length,1);
    a.api().settings.autoUpdateCheck=true;
    scheduled();
    await a.tick(2);
    assertEqual(a.fetch.callsTo('/update-check').length,2);
  });

  it('clears a skipped version from settings', async () => {
    const a = await boot({
      storage: { friendly_chat_settings_v1: JSON.stringify({ skippedVersion: '1.5.0' }) },
      routes: [['/update-check', () => UPDATE]],
      electronAPI: electronUpdateAPI(),
    });
    a.click('.skip-btn');
    await a.api().checkForUpdate();
    a.click('#settings-btn');
    a.click('#set-clear-skip');
    assertEqual(a.api().settings.skippedVersion, '');
    assert(!a.$('#update-banner').classList.contains('hidden'), 'the banner should come back');
  });
});

// The CTCP byte `/me` arrives wrapped in, built rather than written literally so
// the file stays plain ASCII.
const CTCP_BYTE = String.fromCharCode(1);

async function joinKick(a, channel = 'kickstreamer') {
  stubKick(a);
  a.type('#ci-kick', channel);
  a.click('#jb-kick');
  await a.tick(3);
  const ws = a.ws.byUrl('pusher.com').pop();
  ws.emit(JSON.stringify({ event: 'pusher:connection_established', data: '{}' }));
  await a.tick(2);
  return ws;
}

describe('app: twitch message quality', () => {
  it('renders /me as an action rather than printing the wrapper', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit(`@display-name=Bob :b!b@b.tmi.twitch.tv PRIVMSG #somestreamer :${CTCP_BYTE}ACTION waves${CTCP_BYTE}\r\n`);
    a.flush();
    const row = a.$('#feed .msg[data-platform="twitch"]');
    assertEqual(row.querySelector('.m-body').textContent, 'waves');
    assertIncludes(row.className, 'action');
    assertEqual(row.querySelector('.m-colon'), null);
  });

  it('keeps emote positions right inside an action', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    // The positions Twitch sends are counted from the text inside the wrapper,
    // so unwrapping late would leave every one of them eight characters out.
    ws.emit(`@display-name=Bob;emotes=25:0-4 :b!b@b.tmi.twitch.tv PRIVMSG #somestreamer :${CTCP_BYTE}ACTION Kappa waves${CTCP_BYTE}\r\n`);
    a.flush();
    assertEqual(a.$('#feed .msg .chat-emote').getAttribute('alt'), 'Kappa');
  });

  it('marks a first message on twitch\'s own flag, and only then', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit('@first-msg=1;display-name=New :n!n@n.tmi.twitch.tv PRIVMSG #somestreamer :hi\r\n');
    ws.emit('@first-msg=0;display-name=Old :o!o@o.tmi.twitch.tv PRIVMSG #somestreamer :hi\r\n');
    a.flush();
    const rows = a.$$('#feed .msg[data-platform="twitch"]');
    assertIncludes(rows[0].className, 'first-msg');
    assertEqual(rows[0].querySelector('.first-tag').textContent, 'FIRST MESSAGE');
    assertNotIncludes(rows[1].className, 'first-msg');
  });

  it('draws the message a reply is answering above it', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit('@display-name=Bob;reply-parent-display-name=Alice;reply-parent-msg-id=p1;'
      + 'reply-parent-msg-body=what\\stime\\sis\\sit '
      + ':b!b@b.tmi.twitch.tv PRIVMSG #somestreamer :in a minute\r\n');
    a.flush();
    const row = a.$('#feed .msg[data-platform="twitch"]');
    assertEqual(row.querySelector('.reply-name').textContent, '@Alice');
    assertIncludes(row.querySelector('.reply-text').textContent, 'what time is it');
  });

  it('shows the Twitch reply target once without shifting emotes or losing highlights', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const { S, addMsg } = a.api();
    S.twitchUserLogin = 'alice';
    const reply = { name: 'Alice', login: 'alice_live' };
    addMsg('twitch', 'Bob', '@ALICE @alice_live Kappa', { reply, emoteMap: { 19: { id: '25', end: 23 } } });
    addMsg('twitch', 'Bob', '@AliceFan hi @Alice', { reply });
    addMsg('twitch', 'Bob', '@Alice hello', { reply: { name: 'Alice' } });
    addMsg('twitch', 'Bob', 'Kappa', { reply, emoteMap: { 0: { id: '25', end: 4 } } });
    a.flush();
    const rows = a.$$('#feed .msg[data-platform="twitch"]');
    assertEqual(rows[0].querySelector('.reply-name').textContent, '@Alice');
    assertEqual(rows[0].querySelector('.m-body').textContent, '');
    assertEqual(rows[0].querySelector('.m-body img').alt, 'Kappa');
    assertEqual(rows[0].classList.contains('mention-highlight'), true);
    assertEqual(rows[1].querySelector('.m-body').textContent, '@AliceFan hi @Alice');
    assertEqual(rows[2].querySelector('.m-body').textContent, 'hello');
    assertEqual(rows[3].querySelector('.m-body img').alt, 'Kappa');
  });

  it('gives a name colour one readable value per theme', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit('@display-name=Bob;color=#0000AA :b!b@b.tmi.twitch.tv PRIVMSG #somestreamer :hello\r\n');
    a.flush();
    const style = a.$('#feed .msg .m-author').getAttribute('style');
    assertIncludes(style, '--author-dark:');
    assertIncludes(style, '--author-light:');
  });

  it('draws the resub message with its emotes and the summary without', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinTwitch(a);
    ws.emit('@msg-id=resub;display-name=Alice;msg-param-cumulative-months=3;emotes=25:0-4 '
      + ':tmi.twitch.tv USERNOTICE #somestreamer :Kappa is great\r\n');
    a.flush();
    const row = a.$('#feed .sys-msg.event[data-platform="twitch"]');
    assertIncludes(row.textContent, 'Alice resubscribed (3 months).');
    assertEqual(row.querySelector('.sys-said .chat-emote').getAttribute('alt'), 'Kappa');
  });
});

describe('app: kick message quality', () => {
  it('draws the message a kick reply is answering above it', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinKick(a);
    ws.emit(JSON.stringify({
      event: 'App\\Events\\ChatMessageEvent',
      data: JSON.stringify({
        id: 'k2',
        content: 'sure',
        sender: { id: 3, username: 'KickFan', identity: { color: '#00AA00', badges: [] } },
        metadata: {
          original_sender: { username: 'Alice' },
          original_message: { id: 'k1', content: 'ready?' },
        },
      }),
    }));
    a.flush();
    const row = a.$('#feed .msg[data-platform="kick"]');
    assertEqual(row.querySelector('.reply-name').textContent, '@Alice');
    assertIncludes(row.querySelector('.reply-text').textContent, 'ready?');
    assertIncludes(row.querySelector('.m-author').getAttribute('style'), '--author-dark:');
  });

  it('shows subscription months, gift messages and moderator names in Kick events', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinKick(a);
    const emit = (event, data) => ws.emit(JSON.stringify({ event, data: JSON.stringify(data) }));
    emit('App\\Events\\SubscriptionEvent', { username: 'Alex', months: 15 });
    emit('KicksGifted', { sender: { username: 'Pat' }, gift: { amount: 20, name: 'Rocket' }, message: 'Wow!' });
    emit('App\\Events\\RewardRedeemedEvent', { username: 'Sam', reward_title: 'Say hello', user_input: '[emote:3:Hi]', emotes: [] });
    emit('App\\Events\\UserBannedEvent', { user: { username: 'Spammer' }, banned_by: { username: 'ModBot' } });
    a.flush();
    const rows = a.$$('#feed .sys-msg.event .sys-body');
    assertEqual(rows[0].textContent, 'Alex subscribed (15 months).');
    assertEqual(rows[1].textContent, 'Pat sent Rocket (20 Kicks). Wow!');
    assertEqual(rows[2].querySelector('.sys-said img').alt, 'Hi');
    assertEqual(rows[3].textContent, 'Spammer was banned by ModBot.');
  });

  it('says a ban in words as well as striking the messages through', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinKick(a);
    ws.emit(JSON.stringify({
      event: 'App\\Events\\ChatMessageEvent',
      data: JSON.stringify({ id: 'k9', content: 'rude', sender: { id: 5, username: 'Rude' } }),
    }));
    ws.emit(JSON.stringify({
      event: 'App\\Events\\UserBannedEvent',
      data: JSON.stringify({ user: { username: 'Rude' } }),
    }));
    a.flush();
    assertIncludes(a.$('#feed .msg[data-platform="kick"]').className, 'deleted');
    assertIncludes(a.$('#feed .sys-msg.event[data-platform="kick"]').textContent, 'Rude was banned.');
  });

  it('reads a timeout out of the expiry the ban event carries', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinKick(a);
    ws.emit(JSON.stringify({
      event: 'App\\Events\\UserBannedEvent',
      data: JSON.stringify({
        user: { username: 'Rude' },
        expires_at: new Date(Date.now() + 300 * 1000).toISOString(),
      }),
    }));
    a.flush();
    assertIncludes(a.$('#feed .sys-msg.event[data-platform="kick"]').textContent,
      'Rude was timed out for 5m.');
  });

  it('keeps housekeeping chatter out of the feed', async () => {
    const a = await boot();
    a.click('.skip-btn');
    const ws = await joinKick(a);
    const before = a.$$('#feed .sys-msg.event').length;
    ws.emit(JSON.stringify({ event: 'App\\Events\\ChatroomUpdatedEvent', data: '{}' }));
    ws.emit(JSON.stringify({ event: 'App\\Events\\StreamerIsLiveStatisticEvent', data: '{}' }));
    a.flush();
    assertEqual(a.$$('#feed .sys-msg.event').length, before);
  });
});
