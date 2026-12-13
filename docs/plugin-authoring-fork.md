## Additions in this build

This build adds to the plugin contract above. The `plugin_authoring_guide`
tool returns this section after the guide.

`ctx.conversation` also offers `registerTimelineItems` (below), and
`ctx.conversation.ui` also has `ReviewViewer`, `Chat` and `TimelineNotice`.

### Timeline items

`ctx.conversation.registerTimelineItems({ id, title, items, subscribe, component })`
adds local lines among a conversation's top-level messages, such as "Giraffe
started Po". Nothing is published: items aren't messages, aren't unread, and
never move the reader.

- `items({ session, channelId })` returns `{ id, at, after?, data? }[]`. `at`
  is Unix milliseconds. An item follows its `after` message when that message
  is loaded, else the last loaded message sent at or before `at`. Items outside
  the loaded history wait until the reader loads it.
- `subscribe(scope, listener)` runs while that conversation is on screen; call
  `listener` when `items(scope)` changes. Poll here, not on every `items` call.
- `component` gets `item`, `session`, `channelId`, `canOpen` and `open`. Draw
  `ctx.conversation.ui.TimelineNotice` for the membership-line look: `avatars`
  (`{ pubkey, name?, agent?, onClick?, label? }`; with `onClick` the avatar is
  a button) and `parts`, strings or `{ text, onClick?,
  label?, tone?, truncate? }`; a part with `onClick` reads like a member name.
  A line with a `truncate` part stays on one line: that part alone shortens
  with an ellipsis (older hosts ignore it and wrap). Check that
  `registerTimelineItems` exists first; older hosts lack it.
