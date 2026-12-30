# Changelog

All notable changes to **MeshCore Chat for Home Assistant** are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/) loosely; entries are most-recent-first.

## 0.4.19-beta.3

- **Fixed:** with meshcore-ha's **Adaptive Channel Message Delivery** turned on, repeater copies that arrived late showed on a channel message but weren't saved, so its routes got shorter when the chat reloaded. They're now stored with the message.

## 0.4.19-beta.2

- **Fixed:** one node advertising an impossible position (such as latitude 2147) blanked the message path map. Such nodes are now left off the map, and a Location card shows a note in place of the map.

## 0.4.19-beta.1

- **Works with meshcore-ha 3.0.8's contact cleanup.** **Clear discovered** no longer deletes the contact sensor of a node that's also on your radio, waits until the radio's contact list has been read, and a cleared node gets its sensor back when it's heard again. On older meshcore-ha, contacts on your radio are now skipped too.
- **Removing a neighbour** from a repeater also clears its SNR and Seen history on meshcore-ha 3.0.8.
- **Fixed:** adding or removing a channel showed "saved" even when the radio rejected it. It now shows an error and leaves the channel list as it was.

## 0.4.18

General release of 0.4.18-beta.1 to beta.29.

- **Replay on the Nodes map.** Play back your stored messages' routes over the last day, week, month, year, everything stored, or dates you choose. Hops show as lines or as **travelling messages** moving hop by hop and leaving fading trails; repeaters glow on the heatmap as they're reached; the messages in the trail are listed beside the map (hover one to see its route). **Live** follows new messages as they're heard, playing each journey as it arrives. Replay has its own settings (range, speed, trail, chats) in the toolbar and a full-width timeline under the map, and uses every node with a location whatever the filters.
- **Heatmap** of where your messages were relayed, in six colour schemes, true to scale at any zoom.
- **A faster, simpler map.** Nodes are coloured dots (tap for the name, › for details); hovering a node in the list rings it on the map. New map buttons: **home** zooms to your companion, and **layers** chooses nodes, hops (with an explanation of guessed hops) and the heatmap. **Your companion** is pinned at the top of the list and ringed on the map. Search sits at the top of the list; sort by last heard, name, key or how much each node relayed.
- **Phones:** filters fold behind a Filters button, replay fits on screen, and dropdowns stay on screen.
- **Custom firmware:** point your companion or a repeater at the GitHub repo of a forked build to compare its version against that repo's releases instead of the official ones.
- **Repeater health reads correctly.** The value Home Assistant calls "Full Events" is three flags, not a count; a busy channel no longer shows as a fault, and each flag is named under **Flags since restart**. The **command log** only flags changes that may not have applied, not unanswered reads or anything a retry fixed.
- **Fixed:** the map coming back empty after switching tabs, dots not appearing until Nodes was toggled, and the guessed-hops setting being ignored in replay.

## 0.4.18-beta.29

- **Live: the whole route shows at once.** When a message comes in during Live, its full route appears straight away as a faint line, with the dot travelling along it, rather than the line only completing once the dot arrived. Live hops are also quicker (0.5 seconds each).

## 0.4.18-beta.28

- **Fixed: travelling messages snapped between nodes in Live.** Live only redrew the map once a second, so a message played as it arrived jumped a hop or two at a time. Live now follows the clock smoothly (about 30 times a second), and each live hop takes 0.8 seconds, so you can watch the dot travel.

## 0.4.18-beta.27

- **Fixed:** a travelling message's bright tail shrank into its destination as it faded after arriving. It now stays where it stopped and fades out in place, leaving the faint full-length trail.

## 0.4.18-beta.26

- **Guessed hops explained.** The layers panel now says what a guessed hop is: a route names each repeater only by a short ID, which several can share; when they do the nearest is assumed, so a guessed (dashed) hop may be the wrong repeater.
- The map's **home** button now sits above the layers button.

## 0.4.18-beta.25

- **Hop style outside replay.** With **Travelling messages** chosen, the hop lines on the still map are now yellow like the travelling messages (guessed ones paler and dashed), instead of always blue. The setting is now called **Hop style**, since it applies in and out of replay.

## 0.4.18-beta.24

- **Travelling messages in Live.** In Live, every message has already arrived by the time it's heard, so travelling messages showed almost nothing. Now each new message is played as it comes in: it travels from the sender to your radio over a few seconds. New messages are looked for every 3 seconds while Live is on (instead of 15).
- **Trails behind travelling messages.** After a message arrives, a faint yellow line stays along its route and fades out over the trail time, in Live and in replay, so a busy period looks busy.

## 0.4.18-beta.23

- **Repeater command log: only flags what needs you.** The header used to count every request that ever went unanswered as a "problem", even ones a retry had fixed. Requests go over the mesh, so the odd lost reply is normal. Now:
  - **Unanswered reads** (region, radio settings, version…) aren't counted: they leave nothing half done. They show in grey with "only a read".
  - **Anything a later attempt managed** is dimmed with "worked on retry" (or, for a change, "applied after all").
  - **A change that may not have applied** (set…, password, region edits, reboot, clear stats, clock sync) is the only thing counted, worded for what it means: *1 change not confirmed*, *not applied* or *rejected*. It clears itself once that setting is changed successfully or read back as applied.
  - *Only problems* is now **Needs attention**.

## 0.4.18-beta.22

- **Fixed: repeaters wrongly shown as "fault".** The value Home Assistant calls *Full Events* isn't a count: since firmware 1.6.1 it's three flags a radio sets the first time something happens, kept until a restart or Clear stats. The Repeaters table showed any of them as "fault". Now:
  - **Channel-busy timeout** (waited over 4 seconds for a quiet moment, then sent anyway) is shown on the repeater as information, not as a problem.
  - **Queue full** (a packet was dropped) and **radio stuck** (took over 8 seconds to start listening again) still show in the table, by name.
  - The Health section lists each flag set as **Flags since restart**, with a tooltip saying what each means. The companion's own flags use the same names and levels.

## 0.4.18-beta.21

- **Fixed:** in the node list beside the map, the scrollbar ran up behind the search box. The search now sits above the list, and only the nodes below it scroll.

## 0.4.18-beta.20

- **Fixed: travelling messages never appeared in replay.** While replay updates the heatmap every frame, MapLibre's "map ready" check stays false, so the travelling-messages layer was never added. Layers now check that the map's style is loaded, which also makes dots, the heatmap and highlighted routes more reliable when the map is busy.
- **Hops in the layers panel.** *Direct hops* is now **Hops**, with **Include guessed hops** under it and a choice of how hops show in replay: **Lines** (white when just used, fading to blue) or **Travelling messages** (each message moving hop by hop as a dot with a yellow trail). Outside replay, hops are always lines.

## 0.4.18-beta.19

- **Fixed: the map coming back empty after switching tabs.** The Nodes page is rebuilt each time its tab opens, and it asked Home Assistant for routes and direct hops all over again, with requests from earlier visits still queued. On a busy mesh the map could stay without heat, hops or routes for many seconds. The last routes and hops are now kept between visits, so the map is drawn at once and refreshed quietly, and a request already on its way is shared instead of sent again.
- **Choose how replay draws routes** (reworked in beta.20).

## 0.4.18-beta.18

- **Your companion on the Nodes map.** Your own radio is now pinned to the top of the node list beside the map, marked **You**, whatever the All/Added/Discovered, type and Heard filters (search still applies). It's drawn on the map as a ringed dot, in normal view and in replay, so routes visibly start or end at your radio. Clicking it shows its key and location, with a shortcut to the Companion tab.

## 0.4.18-beta.17

- **Replay layout.** While replay is on, the toolbar holds only replay's settings (range, speed, trail, chats, Live) and **Close**; everything that doesn't affect replay is hidden until you close it. The bar under the map is now one slim row: play controls and a full-width timeline (the time sits under it on phones).
- **Replay places every node.** Routes are drawn using every node with a known location, so the Heard period and node filters no longer drop repeaters from replay.
- **Map buttons.** *Map shows* is now a layers button on the map, beside ⤢, with the same options (nodes, direct hops, guessed hops, heatmap and colours). A new **home** button zooms to your companion.
- **Search** sits at the top of the node list beside the map (still in the toolbar on phones and in List view).
- **▶ Replay** is a smaller button at the far right of the toolbar, where **Close** appears during replay.

## 0.4.18-beta.16

- **Replay dates stay out of the timeline's way.** With **Choose dates…**, the dates now sit behind one compact button (e.g. "8 Dec, 09:00 – 9 Dec, 13:00 ▾") that opens the From and To pickers, instead of two wide boxes squeezing the timeline.

## 0.4.18-beta.15

- **Still heatmap in true proportion.** Each repeater's heat now follows how many messages it relayed in the Heard period. Before, every repeater that relayed anything showed at least 30%, so a repeater with one message looked almost as warm as a busy one.
- **Replay brightness follows the range on screen.** What counts as "fully lit" is now worked out from the timeline's chosen range (and ticked chats), not from everything loaded, so a quiet day isn't dimmed by a busy month loaded earlier. It's also worked out in one pass, so opening replay over a long range no longer stalls the page.

## 0.4.18-beta.14

- **Replay reaches all your history.** The 20,000-message limit on replay is gone. Replay now loads just the chosen range (a year of messages for Last year, all of them for Everything stored) and fetches further back only when you pick a longer range. The heatmap loads only its Heard period.
- The database now reads only messages in the requested time window, so the live update every 15 seconds stays light.
- The replay bar stays usable when the chosen range has no messages, so you can pick a longer one.

## 0.4.18-beta.13

- **Replay time range.** Choose what the timeline covers: the last 24 hours, 7 days, 30 days or year, everything stored, or **Choose dates…** for a start and end date and time. The bars, scrubber and playback all follow the range, and the choice is remembered (custom dates aside). Live switches a custom range back to the last day.

## 0.4.18-beta.12

- **Fixed:** on a phone, the Nodes page's **…** menu (and other dropdowns) could open partly off the left of the screen. Dropdowns on the Nodes and Chat pages and the replay Chats menu now nudge themselves back onto the screen.

## 0.4.18-beta.11

- **Fixed:** turning off *Include guessed hops* had no effect on replay or the heatmap. Guessed hops are now left out of pulses, glow, the heatmap, relay counts and highlighted routes too.
- **Fixed:** the replay play symbol was missing in the phone app, and pause/stop showed as emoji. They're now drawn icons, the same everywhere.
- **Fixed:** the Map shows menu could open partly off the left of the screen, and moved depending on which layers were on. It now opens under its button at a fixed width, kept on screen.

## 0.4.18-beta.10

- **Custom firmware source.** Running a forked build? Under the firmware version (Companion tab, and each repeater's General card) choose **Custom firmware?** and name the GitHub repo it comes from. The panel shows that repo's newest release for that kind of radio next to what the radio reports, marked *installed* or *differs*, and hides the official update badge for it. Admins only; see INSTRUCTIONS.md.
- **List and map point at each other.** On the Nodes map, hovering a node in the left list rings it on the map (clicking still opens it). In replay, hovering a message draws its route on the map in white; click it to keep the route shown.

## 0.4.18-beta.9

- **Heatmap stays true to scale when zoomed out.** Zoomed out past county level, the heatmap used to keep its blob size, so a whole region's repeaters merged into one big red disc covering several countries. Below county level the blobs now shrink with the map, so the heat stays over the area your repeaters actually cover.

## 0.4.18-beta.8

- **Replay on phones.** The replay bar now fits a phone screen: play controls, time and Live on one row, the timeline full width, then speed, trail and chats side by side.
- **Filters fold away on phones.** On narrow screens the Nodes filters (which nodes, types, sort, heard, map shows) sit behind a **Filters** button, which shows how many are set. The header drops from five rows to two, so the map gets far more room. Wide screens are unchanged.
- **Fixed:** on short screens (such as the Home Assistant phone app) the map spilled over the replay bar, hiding the play buttons and covering the timeline with the legend. The map now keeps a usable size and the page scrolls instead.

## 0.4.18-beta.7

- **Your own messages in replay and the heatmap.** Messages you send now show in the replay list and on the map, travelling out from your radio along the repeaters you heard echo them. They also count towards the heatmap and relay counts.
- **Fixed:** the dots (and sometimes the heatmap) didn't appear when the map first opened, until Nodes was turned off and on. If the map wasn't quite ready, they were never added; they now retry until it is.

## 0.4.18-beta.6

- **Heatmap colours:** with Heatmap ticked in Map shows, pick a scheme: Classic, Thermal, Sunset, Aurora, Neon or Ocean. Applies to the still heatmap and replay, and is remembered.
- **Nodes are always dots.** The ⁘ / 📍 button on the map is gone (labelled pins remain only as a fallback on maps that can't draw dots).
- **Fixed:** turning Nodes off in Map shows didn't hide them until the dots button was pressed.

## 0.4.18-beta.5

- **Map shows is now a picker:** turn nodes, direct hops and heatmap on or off in any mix (for example heatmap without nodes, or hops and heatmap together). "Include guessed hops" sits under Direct hops. Your previous choice carries over, with nodes on.
- **Replay Live follows now.** Press **Live** and it stays lit (● Live): the playhead moves with the clock, and new messages appear on the map and in the list as they're heard, without refreshing. Dragging the timeline, ⏮ ⏭ or play leaves Live.
- **The list can show the latest while you look back.** Away from Live, a toggle above the list switches between **At playhead** and **Latest** (what's been heard recently, kept up to date).

## 0.4.18-beta.4

- **Replay: a message's journey now ends when you heard it.** Pulses used to set off at the time a message was heard, so after pressing **Live** (or pausing) recent messages were left frozen part-way along their route. Each journey is now played so it reaches your radio at its heard time, which is when it actually arrived. At Live, nothing is still travelling.

## 0.4.18-beta.3

- **Heatmap on the Nodes map** (Map shows: heatmap): where your heard messages were relayed, in the classic five colours (blue → cyan → green → yellow → red). Every relaying repeater counts, busier ones more. Follows the Heard period. Drawn by the map itself, so it stays smooth.
- **Replay** (⏵ Replay next to Map shows): plays back the routes of your stored messages.
  - A timeline under the map with bars for how busy each moment was; drag it, or play at 1 minute, 10 minutes, 1 hour or 6 hours per second. ⏮ ⏭ jump an hour; **Live** jumps to now.
  - Each message sends a pulse travelling hop by hop along its route. With the heatmap, a repeater glows as the pulse reaches it and fades over the **trail** (15 minutes to 24 hours); with direct hops, hops light up and fade the same way.
  - **Chats** chooses which chats to replay.
  - The list on the left shows the messages heard in the trail.
- **Map list sorting:** sort by most relayed or newest seen (when a node first appears in your stored routes), as well as last heard, name and key; and a ↓ / ↑ button to reverse the order. Name sorting ignores leading emoji. With the heatmap on, each row shows how many messages it relayed.

## 0.4.18-beta.2

- **Tapping a dot shows its name first.** A small bubble above the dot shows the node's name, type, key and when it was last heard, with a › button; tap the bubble to open the full details. Tap empty map to close it. (Labelled pins and the list still open details straight away.)

## 0.4.18-beta.1

- **Nodes as dots on the Nodes map.** Nodes are now small coloured dots drawn as one map layer, instead of a labelled pin per node. On a map of about 600 nodes, panning went from roughly 7 frames a second to over 150 in testing. Hover a dot for its name and key, tap it for its details; the selected node is bigger with a white ring. The new ⁘ / 📍 button on the map switches back to labelled pins (with grouping) if you prefer them; the choice is remembered in this browser.
- Build tool update (terser) for a Dependabot alert; it doesn't affect the panel itself.

## 0.4.17

General release of 0.4.17-beta.1 to beta.9.

- **Messages are now kept in a SQLite database.** Chats saved as JSON files by earlier versions are copied in on first start, in the background; the JSON files are kept as a backup. Chats can hold up to 100,000 messages each.
- **Message storage settings in the panel** (Settings → Message storage): how long to keep messages per kind of chat and per chat, a total size limit, spam clean-up, an overview of space used, and **Clear history…** per chat. Admins change them; everyone can see them. The integration's old Configure form is gone and its values are carried over.
- **Direct hops on the Nodes map** (Map shows: direct hops): lines between nodes heard passing messages straight to each other, thicker when busier, dashed when one end is guessed; drawn as a single map layer so it stays smooth.
- **Nodes map:** the list follows the map selection; on phones a picked node shows a one-line bar instead of covering the map; much less lag from constant redrawing.
- **Route button explains missing routes:** messages too big for the radio to report their route show a greyed Route button with the reason.

## 0.4.17-beta.9

- **New defaults for fresh installs:** channels and rooms keep 10,000 messages or 1 year, DMs are kept forever, a 1 GB total size limit, and spam is deleted after 7 days. Existing installs keep the settings carried over from before (no size limit, spam kept) until changed.

## 0.4.17-beta.8

- **Message storage settings in the panel** (Settings → Message storage). Everyone sees them; only admins can change them.
  - **Per kind of chat:** most messages per chat and oldest kept, separately for channels, direct messages and rooms. A message goes when its chat passes either.
  - **Per chat:** keep forever, or a chat's own count and age; and **Clear history…** for one chat.
  - **Total size limit** (your choice of MB, or none): trims the oldest messages of the biggest chats first, never chats kept forever.
  - **Spam:** keep it, or delete it after a number of days. Home Assistant now checks the spam rules itself for this, with the same results as the panel (the same 33 test cases run against both).
  - An overview of how many messages are stored and the space they take.
  - Applied when messages arrive, hourly, and straight after a change.
- **The integration's Configure form is gone.** Its two values (max messages, retention days) are carried over to every kind of chat on the first start, so nothing changes until you change it. Fresh installs start with the defaults in beta.9.

## 0.4.17-beta.7

- **SQLite is now the only message store.** The JSON store and the **Message storage** option are gone.
  - **Your chats are kept:** on the first start after updating, chats saved as JSON files are copied into the database in the background, and the JSON files are left untouched as a backup. Messages arriving during the copy are kept and none are doubled. If you'd already switched to SQLite, nothing is copied again.
  - **Max messages per conversation** goes up to 100,000, counted separately for each channel, DM and room.

## 0.4.17-beta.6

- **Optional SQLite message storage (beta).** A new **Message storage** choice in the integration's options (Settings → Devices & Services → MeshCore Chat → Configure): *JSON files* (the default, unchanged) or *SQLite database*.
  - With SQLite, every message is a row in one database, so a new message writes just that row and opening a chat reads only what's shown. Chats can hold up to **100,000 messages** (JSON stops at 5,000, as before).
  - **Switching on** copies existing messages in, in the background, keeping the JSON files as a backup. Messages arriving during the copy are kept, and none are doubled.
  - **Switching off** copies the newest messages of each chat (up to your limit, at most 5,000) back to JSON; the database is kept.
  - In testing a 100,000-message chat stored a new message in about 2.5 ms, opened in 0.1 ms and searched in about 30 ms.
- The spam filter's preview now reads only each chat's newest messages instead of whole chats.

## 0.4.17-beta.5

- **Direct hops draw much faster.** Home Assistant's map makes its own data source and several layers for every line, so 400 hops meant over 1,000 map layers redrawn on every frame while panning. Hops are now drawn as one layer straight on the map (the solid ones and the dashed guessed ones), which roughly halved frame times in testing.
  - Busier hops are drawn **thicker** as well as stronger, and guessed hops are **dashed** again, as in the demo.
  - Hover a line (or tap it on a phone) for the two nodes and how many messages passed between them.
  - If the map can't be reached that way (Home Assistant's older Leaflet map), it falls back to the old drawing, limited to the 120 busiest hops.

## 0.4.17-beta.4

- **Nodes map much less laggy, especially with direct hops on.** Every refresh of the panel (about once or twice a second, as Home Assistant updates) handed the map a newly built list of nodes and hops, so it redrew every node and every line each time. It now only redraws when something actually changes.

## 0.4.17-beta.3

- **Node card on phones no longer covers the map.** Picking a node on a narrow screen now shows a one-line bar at the bottom of the map: name, type and, with direct hops on, how many hops it has. Tap it for the full details; ✕ closes it. Larger screens keep the full card.

## 0.4.17-beta.2

- **Direct hops on the Nodes map.** A new **Map shows** choice next to Heard: *nodes* (as before) or *direct hops*, lines between nodes heard passing messages straight to each other, worked out from the routes of your stored messages. Busier hops are drawn stronger. Hover a line's end for the two nodes and how often. Hops follow the **Heard** period, and hops seen only once are hidden.
  - Routes name repeaters by a short key, often shared by several. A hop is matched when only one known repeater has that key, or guessed when one of them is clearly nearest a neighbouring hop; guessed hops are drawn in amber and can be hidden with **Guessed hops**. Hops that can't be placed are left out, and the legend says what share that was.
  - With a location set on your radio, the last hop of each route is drawn to it.
  - Selecting a node highlights its hops and fades the rest.
- **Nodes map list follows the map.** Picking a node on the map now highlights its row clearly and scrolls the list to it.
- Correction to beta.1's notes: on the Public chat checked, 56 of 499 messages had no route, and 52 of those were over the radio's size limit by our estimate; the other 4 were within a few bytes of it. (The earlier "90 of 990" counted the same messages several times.)

## 0.4.17-beta.1

- **Route button explains missing routes.** Some channel messages arrive with a hop count but no route. That's the companion radio: it only passes a heard packet on to Home Assistant when it fits one serial frame (176 bytes), so long messages, long sender names and many hops lose their route. On your Public chat this matched exactly: all 90 messages without a route were over the limit, all 900 with one were under. The Route button now shows greyed out on these messages; tap it to see why. Nothing in Home Assistant can recover the route, because it never reaches it.
- Tests: fixed a missing `favKey` in several test mocks that filled the test output with errors.

## 0.4.16

- **Security fix:** node names in a message's **Route** map tooltips weren't HTML-escaped (since 0.4.11). Home Assistant's map renders those tooltips as HTML, so a node advertising a crafted name could inject HTML or script into the panel when you hovered its point on the route. Names are now escaped, with tests using hostile names. Everyone on 0.4.11–0.4.15 should update. The rest of the panel was checked for the same pattern: marker labels, links and messages were already safe.

## 0.4.15

Full release of the 0.4.15 betas (beta.1 to beta.14). Highlights:

- **Spam filter** (off by default; Settings → Spam filter, ⋯ in a chat, or tap a message → Mark as spam): rules of words or phrases, regex, sender name or key in nested And/Or groups, each applying to the chats you pick, with a preview before saving. Blocked messages fold into a line or are hidden, never deleted, and Not spam undoes it. Mark as spam asks new or existing rule first. Rules can be exported and imported as JSON. One shared rule set for everyone.
- **Favourite chats**: star channels, rooms or DMs to pin them in a ★ Favourites section, saved per Home Assistant user across devices.
- **Repeater commands go one at a time**, for every tab and user, so replies can't be taken by the wrong command. Late replies are dropped while the repeater settles, reads retry once, and a change with no reply is read back instead of being sent again: if it can't be confirmed, nothing after it runs, including a reboot.
- **Command log** on each repeater's page: commands paired with replies, who sent them and from where, plus retries and dropped late replies.
- **Companion Edit → Review → Confirm** for radio and location.
- **Fixes**: Home Assistant's keyboard shortcuts no longer fire while typing in our windows; the Nodes map list follows Sort; ⋯ menus stay on screen; odd characters in filters are stored and matched exactly.
- Docs: README and INSTRUCTIONS cover all of the above.

See the beta entries below for full details.

## 0.4.15-beta.14

- **Command log on each repeater's page** (at the bottom, folded; admins only). Every command sent to the repeater, paired with its reply: who sent it and from where (Edit radio, Read location, Find neighbours, the Command box…), plus what the queue did: *no reply*, *waited 15 s for its turn*, *read back: applied ✓*, *doesn't fit · read stopped*, and late replies that were dropped while settling. **Only problems** filter and **Copy log**. Keeps the last 200 lines per repeater, shared by everyone using this Home Assistant. Passwords and keys are never logged (they show as "…"). Replies still appear in the repeater's DM as before.

## 0.4.15-beta.13

**Repeater commands can no longer get each other's replies.** A repeater's reply doesn't say which command it answers, so before this, a slow reply, two tabs or two people at once, or the Command… box during a read could put one setting's value against another (e.g. latitude shown as longitude), or start a knock-on where every later value is off by one.
- **One command at a time per repeater, for everyone** using this Home Assistant: reads, changes, actions and the Command… box all take turns. A command with nothing ahead of it goes straight out; different repeaters never wait for each other.
- **After a missed reply, the repeater is left quiet for 15 s** before the next command, and anything that turns up late is dropped instead of being taken as the next answer.
- **The repeater page shows the state**: "Waiting for Winterfield to answer `get tx` (9 s) · 1 more waiting their turn", or "settling" after a missed reply.
- **Reads retry once** (after no reply, or after a reply that doesn't fit). If it still doesn't fit, the read stops and the card says **"⚠ last read may be mixed up · read again"**.
- **Changes are never re-sent blindly.** If a change gets no reply, it's read back: *applied* carries on, *not applied* stops, and *can't tell* stops everything after it, **including the reboot after a radio change**, and asks you to read the card again first.
- **Stricter checks on number-only replies**: TX power, advert intervals and flood max must be whole numbers in their allowed ranges, and latitude and longitude must be in range, so a stray number is far less likely to pass as the wrong setting.

## 0.4.15-beta.12

- **Favourite chats.** Star any channel, room or DM and it moves into a **★ Favourites** section at the top of the chat list, in the order you starred them. Star from the ☆ that appears when you hover a chat, or from a chat's ⋯ menu → *Add to favourites* (the way on phones). Favourites are saved on the server for each Home Assistant user, so they follow you between devices, and other people keep their own. A favourite DM stays listed even with no messages yet. Search and the Unread filter still apply.

## 0.4.15-beta.11

- **Import shows the filters, not a paragraph.** Pasted or loaded rules appear as the builder's And/Or boxes (read-only), with a count. **Open in the rule builder →** then opens it as a new, unsaved rule with its name and "Applies to" filled in (a name you already use gets " (2)"), so you can edit before saving. Importing into a group shows the same preview before adding.

## 0.4.15-beta.10

- **Export** no longer prints the whole rule out in words; it just says how big it is ("21 filters"). **Import**, and the rule editor for long rules, show the same count with "show what it blocks" to unfold the full text.

## 0.4.15-beta.9

- **Share spam filters.** In *Manage rules*, a rule's ⋯ → **Export (share)…** gives JSON to **Copy** or **Download**. **Import…** takes pasted JSON or a .json file, shows what it reads as and what it would hide, and adds it as a new rule. In the rule editor, a group's ⋯ has **Export this group…** and **Import into this group…**, for sharing just part of a rule. Chats picked in "Applies to" aren't exported, as they only exist on your Home Assistant; whole types like "All channels" are. Imports are only read as filters and are checked like typed ones (nothing in them runs).
- **Odd characters are safe in filters.** Quotes, backslashes, `<`, `%`, regex symbols, emoji and any script are stored and matched exactly as typed (a phrase is never treated as a regex). Characters that can't be stored (hidden control characters, broken emoji halves) are refused with a message instead of breaking the save.
- **Settings → Spam filter**: the rule count now sits in the description line, so it doesn't look clickable.

## 0.4.15-beta.8

- **Settings → Spam filter** no longer lists every rule. It shows the mode and a count ("12 rules, 9 switched on"), with **+ New rule** and **Manage rules…** for the full list.

## 0.4.15-beta.7

- **Fix:** on the Nodes tab's map view, the list beside the map ignored the Sort menu and always showed the most recently heard first. It now follows Sort (last heard, name or key prefix), the same as the list view.

## 0.4.15-beta.6

**Spam filter: nested rules, a clearer Mark as spam, and a home in Settings.**
- **Rules are now And/Or groups, like D365's filters.** Every group has its own **And / Or** switch and can hold filters and more groups, up to 4 levels deep (children of children). E.g. *"wadamesh.com" OR (("trademark" OR "Kirby") AND (name is X OR name is Y))*.
- **Rearranging:** drag a filter or group by its ⠿ handle, or use **⋯ → Move to** (works on phones). Tick filters and use **Group as And / Or** to wrap them in a new group. A group's ⋯ has **Ungroup**, which keeps its filters. Each filter and group shows how many recent messages it catches; long groups fold after 5.
- **Mark as spam asks where first:**
  - **A new rule** → name it (optional; blank becomes **Rule 1**, **Rule 2**…) → what to block → where it applies → Create.
  - **An existing rule** → pick it (searchable) → what to block → the rule opens in the editor with the new filter highlighted, so you can move or group it before saving.
  - It also tells you if that exact filter is already in a rule.
- **Settings tab → Spam filter**: the mode, every rule with an on/off switch and Edit, **+ New rule**, and the full window (search, duplicate, delete, test a message, blocked messages).
- **Rule names are unique** (ignoring capitals).
- The editor's preview now shows what your change adds or un-hides.
- **Fix:** ⋯ menus could open off the edge of the window.
- **Upgrade:** existing rules are converted automatically and block exactly the same messages. E.g. 20 one-message boxes become one Or group with 20 filters.

## 0.4.15-beta.5

- **Fix:** Mark as spam → *Add to* an existing rule failed with "A rule needs at least one condition" once the rule had 20 OR groups. A rule can now hold 200, and the error says what's actually wrong. Rules that are full show "(full)" and can't be picked.
- **Clearer preview when adding to a rule:** it now counts only what the new condition adds ("Would also hide 1 more… (the rule already catches 20)"), instead of everything the rule already hides.

## 0.4.15-beta.4

- **Fix:** the spam filter's rule editor (and Mark as spam / Not spam) could jump back to the main list every few seconds, losing what you were typing, whenever Home Assistant refreshed the page in the background. That made renaming a rule nearly impossible.

## 0.4.15-beta.3

- **Fix:** typing in the spam filter, repeater and Companion edit windows could open Home Assistant's own search or command bar (e.g. pressing **E** opened entity search). Key presses now stay in the window; Escape still closes it.

## 0.4.15-beta.2

**Spam filter** (off by default). Open it from ⋯ → *Spam filter*, the shield in the chat header (shown while it's on, with how many are blocked in that chat), or tap a message → **Mark as spam**.
- **Modes**: Off · On, show a line ("3 blocked messages · Show") · On, hidden. Blocked messages are never deleted.
- **Rules** have a name and conditions: *word or phrase* (contains / whole word), *regex*, *sender name*, *sender key*, each of which can be negated (doesn't contain, is not…). Conditions in a box must all match (AND); the rule blocks if any box matches (OR).
- **Applies to**: All chats, or per type (Channels / Rooms / DMs) with "All" or picked chats, searchable.
- **Before saving**, a preview shows which of your last 500 received messages it would hide. A test box shows which rule would catch a pasted message.
- **Mark as spam** offers the exact text, a phrase from it (tap the words), the sender by name, or by key (DMs and rooms only, as channel messages carry no key), into a new rule or added to an existing one.
- **Not spam** (on a blocked message): show just this message, remove the part of the rule that matched, edit the rule, or turn it off.
- One shared rule set for everyone using this Home Assistant, editable by any user. If two people save at once, the second is told and shown the latest version rather than overwriting it.
- Not yet: unread counts and chat list previews still include blocked messages.

## 0.4.15-beta.1

**Companion: Edit → Review → Confirm**, like repeaters:
- **Radio transmission settings** are shown read-only with an **Edit** button. The edit window marks changed fields; *Review changes* lists Now → New. Changing frequency, bandwidth, SF or CR warns that your radio leaves the current mesh and needs a tick before *Save*. Limits match the firmware (SF 5–12, TX power 1–30 dBm).
- **Location** shows the position and source, with **Edit**: Manual (type it or drop a pin on the larger map) or GPS; the last manual spot is filled in when switching back from GPS.
- The always-editable fields and Apply buttons are gone; Edit buttons sit at the bottom of both cards.

## 0.4.14

Full release of the 0.4.14 betas (beta.1 to beta.11). Highlights:

- **Repeaters tab redesign**: summary bar with "N need attention" and an expandable, sortable list; the same tiles, graphs and message activity (with duplicates) as Companion; Health with fault flags, requests answered, clock drift, firmware and status poll.
- **Repeater settings over the mesh, on demand**: General, Location and Radio cards read when you ask and remembered with their age; Edit reads fresh, then Review → Confirm (radio changes warn when they won't match your companion). Regions and default scope are readable and editable.
- **Message allowance aware**: reads pause instead of failing, with a plain explanation; guest logins clearly limited.
- **Repeater ⚙ settings**: rename, admin and guest passwords, private key import (export explained: USB only), clear stats, reboot, OTA.
- **Companion** (was "My radio"): firmware update explanation, label fixes.
- Works with MeshCore integration 3.0.6 (new allowance sizes, room post authors).

See the beta entries below for full details.

## 0.4.14-beta.11

**Repeater settings (⚙ next to Online)**, admins only, one message each:
- **Rename…**
- **Change admin password…**: reminds you to update it in the MeshCore integration too, or status polling stops. The repeater's reply (which repeats the password) is never shown or logged.
- **Set guest password…** (the current one is never shown).
- **Key management…**: *Import* sets a new private key (128 hex, or a 64-character seed) and reboots; clear warning that the repeater gets a new identity and must be added again in the MeshCore integration. *Export* explains that the firmware only gives out a repeater's key over a USB cable (`get prv.key` in a serial console), never over the mesh.
- **Clear stats…** resets counters and fault flags.
- Hidden sensors, Issue command, Reboot and Start OTA as before.

## 0.4.14-beta.10

- Repeaters: the Location and Radio transmission settings **Edit** buttons sit at the bottom of their cards (lined up), and the Edit buttons no longer have a pencil.

## 0.4.14-beta.9

- Repeaters: **Find neighbours** is only offered when the MeshCore integration collects neighbours for that repeater (*Enable Neighbor Entities*). Otherwise the card explains where to turn it on, instead of sending a request whose results you couldn't see.

## 0.4.14-beta.8

- Repeaters: the list toggle is shown with a single repeater too ("Show list ▾").

## 0.4.14-beta.7

- **"My radio" is now "Companion"** (tab, README and instructions).
- Repeaters list: faults are picked up again (their sensor isn't shown as a tile, so it was missed), and the status column uses coloured badges.

## 0.4.14-beta.6

- **Simpler top of the Repeaters tab**: the row of small repeater cards is gone. One wide bar says e.g. "3 repeaters · ⚠ 1 needs attention" (or "all OK"), with **Show all 3 ▾** to open the sortable list. Picking a repeater opens it and folds the list away. The list now works on phones too (fewer columns).

## 0.4.14-beta.5

For MeshCore integration 3.0.6:
- **Message allowance wording**: repeater commands share the allowance with your **direct** messages (channel messages moved to the flood allowance in 3.0.6). The window now says so, mentions that nearby (0-hop) repeaters cost a quarter as much, and reads refill rates like "1½ a minute" correctly.
- **Room post authors**: when the MeshCore integration includes the post's author on the message (3.0.6+), that name and key are used; older versions still work out the author from the raw packet.

## 0.4.14-beta.4

- **Regions keep their nesting**: the General card now reads e.g. "#uk › #wales › #sa, #carmarthen", with blocked regions marked.
- **Default scope**: shown in General and editable in the region editor (the region stamped on the repeater's own adverts; firmware 1.15+). Older firmware says it isn't supported.
- **Names with #**: regions are shown as people write them (#sa). The unused *Home* column is gone; * now reads "messages with no region".

## 0.4.14-beta.3

- **Edit says what it's waiting for.** Clicking *Edit* on a repeater's radio or location settings opens the window straight away with "Asking Hilltop RPT for its current settings · 4 of 6"; the form appears once it has answered. Cancel stops waiting; failures are explained in the same window.
- **Edit regions.** ✏️ next to *Regions* reads them (1 message) and lets you add a region (top level or inside another), remove one, repeat or block floods per region (including * for messages with no region, with a warning), and pick the home region. Changes are sent one message each, then saved so they survive a reboot, then read back.

## 0.4.14-beta.2

- **Edit windows now open.** After *Edit* read the card, the edit window could stay hidden behind the page. Repeater dialogs now use the browser's own modal window, which always sits on top. If a setting didn't come back, it now says which one.
- **Regions in plain words**: "*^ F" now reads "All traffic · floods repeated"; named regions show as e.g. "uk, kent (home)", with blocked ones marked. Hover for the raw setting.

## 0.4.14-beta.1

**Repeaters tab redesign**
- **Device strip** at the top: one small card per repeater (online dot, battery bar, last answered), problems first with a coloured edge. "⚠ N need attention" summary and an optional sortable **Overview** table on desktop.
- **Same layout as My radio**: noise floor, SNR, RSSI, radio activity, sent and received tiles with graphs and the larger chart; message activity chart now includes **duplicates**. Graphs use the core integration's per-poll rate sensors and reload as soon as a new status arrives.
- **Health**: uptime, send queue, faults (decoded as the three firmware flags, not a count), requests answered in 24 h, last answered, clock drift (estimated from adverts, or exact with *check*), firmware, and the status poll interval with a link to change it.
- **Settings read over the mesh, on demand**: General, Location and Radio cards each have *read* with their message cost. Values are remembered on the server with their age. Nothing is read in the background.
- **Edit → Review → Confirm** for radio settings (warns if the new radio settings won't match your companion, tick box, then *Save and reboot*), and for location (GPS or manual, share in adverts, drop a pin). Edit always reads the card fresh first. Limits match the firmware (local advert 60–240 min, flood advert 3–168 h, flood max ≤ 64).
- **Message allowance**: reads pause instead of failing when the core integration's message allowance is used up, with a plain explanation of what it means.
- **Guest logins**: shown clearly; settings, adverts, clock sync and commands are disabled with "Needs the admin password".
- Clock sync is only offered when the repeater is slow (the firmware can't move a clock back). Neighbours card explains what is listed and has *Find neighbours*.

**My radio**
- Firmware row explains the update check (official releases, version number only) and shows "official X out".
- "Error" → "Errors", "Radio faults since restart" → "Faults since restart", duplicate colour now purple everywhere, chart legend colours fixed.

## 0.4.13

Full release of the 0.4.13 betas (beta.1 to beta.15). Highlights:

- **Rooms**: their own section in Chat, password login by flood with a saved password, access level, *Check for new posts*, room authors and duplicate posts merged.
- **My radio redesign**: noise floor, SNR and RSSI tiles with graphs, radio activity, messages sent/received, message activity chart with periods and a link to Home Assistant History, Health (uptime, faults, contacts limit, firmware).
- **Location**: map with click-to-place pin, the last manual location remembered on the server, GPS mode shows the radio's own fix.
- **Nodes**: multi-type filter, *Heard within* with a custom date, *Clear stale nodes*.
- **Export private key** (admins only).
- New logo, side panel icon, Marketplace icon and README.

See the beta entries below for full details.

## 0.4.13-beta.15

- **Click to place your location.** In *Drop a pin on the map*, click anywhere on the large map and the pin moves there; then press *Use this location*.
- Marketplace icon now uses the Home Assistant blue, matching the banner.
- Updated My radio screenshot.

## 0.4.13-beta.14

- **Export private key.** My radio → ⚙ → Key Management now has *Export Private Key*, next to Import. Admins only; you type EXPORT to confirm. The key is read from the radio on request, shown masked with Reveal, Copy and Download backup, and cleared when you close the dialog. Home Assistant never saves it. It's in the same 128-character form Import accepts. Radios whose firmware has export turned off say so.

## 0.4.13-beta.13

- My radio: the remembered manual location is kept by MeshCore Chat on the Home Assistant server, per radio, instead of in the browser, so every device and browser sees it.

## 0.4.13-beta.12

- My radio: with the location source on **GPS**, Latitude and Longitude are empty and locked ("From GPS"); the map shows the radio's GPS position. Your last manual coordinates are remembered in this browser and come back when you switch to Manual (and are sent when you apply).
- My radio: **General** is laid out two by two.
- My radio: **Share my contact** opens the same share window as in Contacts (QR code, chat code, link, send to nearby radios). Both use one shared component, so changes apply to both.

## 0.4.13-beta.11

- My radio: **📍 Drop a pin on the map** (was "Place on a larger map") only shows when the location source is Manual.
- My radio: the "Home Assistant Zone" location source is no longer offered (it's still shown if your radio already uses it, so nothing changes until you pick another).
- My radio: **Radio transmission settings** (was "Advanced radio settings") is always open, beside Location.
- My radio: the card header just shows the name and "Companion"; the Show on map button, key and added-node count are gone (the key and contact count are in General and Health). Firmware moved to **General**.

## 0.4.13-beta.10

- My radio: **General** is a full-width box under the radio card, with hardware, connection and public key side by side.
- My radio: **Location** on the left and **Advanced radio settings** on the right (open by default, with its warning).
- My radio: **📍 Place on a larger map** (manual location only) opens a large map with a draggable pin; drag it and press **Use this location** to fill in the coordinates, then **Apply Location Settings** as before.

## 0.4.13-beta.9

- My radio: tiles in two rows. Signal: Noise floor · SNR · RSSI. Traffic: Radio activity · Messages sent · Messages received. SNR has its own tile and graph (it can dip below 0 dB; LoRa still decodes a little under the noise).
- My radio: the map moved into the Location card, above the coordinates; it follows the coordinates as you edit them.
- My radio: **🗺 Show on map** in the card header opens the Nodes map centred on your radio.

## 0.4.13-beta.8

- My radio: new layout. Six equal tiles, three per row (Noise floor · Last message strength · Radio activity / Sent · Received · Location), so the graphs have room and there's no empty space. Two per row on narrower screens, one on phones.
- My radio: the noise floor has its own tile and graph.
- My radio: battery is a small badge next to Connected (with a level bar); click it for its chart.
- My radio: graph keys no longer run together.

## 0.4.13-beta.7

- My radio: the tiles' small graphs show their highest and lowest values, "24 h ago … now" and the unit, with a key when a graph has more than one line. Hover a graph to read the value at that time.
- My radio: clicking a tile (or its graph) opens a larger chart with **all** of that tile's lines, labelled axes, 6 h – 30 d periods and hover read-outs: Radio activity shows transmitting and receiving, Sent shows flood and direct, Received shows flood, direct and errors, Signal shows noise floor and last-packet RSSI. Each line has **Open in Home Assistant** for that sensor's own history and settings.

## 0.4.13-beta.6

- The integration's icon (shown in HACS, Devices & Services and update dialogs) is now the new MC HAC speech-bubble logo instead of the original radio icon.

## 0.4.13-beta.5

### My radio
- Small 24-hour graphs in the Battery, Signal (now also showing the noise floor), Radio activity, Sent and Received tiles, from Home Assistant's recorded statistics.
- Radio activity shows the last 24 hours (worked out from the radio's airtime totals), instead of the average since the radio last restarted.
- Message activity chart now works for your own radio (it was empty before), with 6 h / 24 h / 48 h / 7 d / 30 d periods. It's worked out from the radio's running totals, so a radio restart doesn't show as a dip. **Raw totals in History** opens Home Assistant's History page for those sensors.
- New **Health** section: uptime, send queue, radio faults since restart, contacts on radio out of the radio's limit, discovered nodes (with the core integration's limit if you've turned it on), and firmware with any available update.
- If Self Diagnostics is off in the MeshCore integration, a note explains what it adds and links to the setting.

## 0.4.13-beta.4

- My radio and Repeaters: the location tile shows a small map of the node's position (tap the expand button for a larger map) instead of repeating the coordinates already shown in the Location settings.

## 0.4.13-beta.3

- Rooms: logins always go by flood (the room's reply gives your radio a fresh route back).
- Rooms: when a password is saved, the login bar shows "Saved password ••••• will be used" with **Change** (and **Use saved password** to go back), instead of an empty password box that looked as if it had been cleared. The ⋯ menu says "Change room password…" when one is saved.

## 0.4.13-beta.2

- Rooms: one login per check. With a saved password it sends just that; without, it tries no password. A login that gets no reply over the direct route is retried once by flood. Before, a check could send up to three logins and run into the core integration's sending limit, which showed as a failed login.
- Rooms: if the core integration's sending limit is reached, the room says so ("try again in 20 seconds") instead of "Couldn't log in", and doesn't count it as a failure.
- Rooms: a failed login lists what was tried ("saved password (direct) – no reply; saved password (flood) – no reply").
- Rooms: the status says "Last logged in 4h ago · read-write · last post 2h ago" instead of "Logged in", since it isn't a live connection.

## 0.4.13-beta.1

### Rooms
- Rooms (room servers) have their own **Rooms** section in the chat list.
- Opening a room logs you in and catches you up on posts you missed: blank password first (works while the room still knows you), then your saved password, then it asks. Logins that get no reply over a direct route are retried once by flood. Passwords up to 15 characters; saved passwords stay on the Home Assistant server and are never sent to the panel.
- Each room post shows its real author (from the key prefix the room attaches), and is dated by when it was posted.
- Shows your access: read-write, admin or read-only. Read-only disables the message box and explains why.
- No background traffic: **⟳ Check for new posts** logs in again when you want an update.
- Detects when the room re-sends posts because it can't hear your radio's replies: "Posts may be delayed", then "Posts paused" with a prompt to check. Re-sent posts are stored once.
- Room posts are limited to 150 characters, like the official app.

## 0.4.12

A big redesign of the panel. Everything below is detailed in the 0.4.12 betas that follow.

- **New layout:** five tabs (Chat, Nodes, My radio, Repeaters, Settings), a bottom tab bar on phones, a new sidebar icon and header logo.
- **Chat:** separate, collapsible Channels and Direct messages sections with previews; delete a message or a whole conversation; message hashes next to the hop count.
- **Reactions** in the MeshCore One format, readable by other apps, with any emoji; reactions from MeshCore Open and plain `@[Name] 👍` messages are understood too. A header toggle shows the raw reaction messages.
- **Replies** quote the message they answer when it's clear which one; you can only reply to someone's newest message.
- **Contacts:** a new Contacts window (grouped contacts, discovered nodes 500 at a time, sorting), add a contact manually from a chat code, link, QR text or public key with an Unverified badge until they're heard, and share contacts as a QR code, code, link or over the air.
- **Nodes:** map or list, selected-pin highlight, details beside the map, multi-type and heard-within filters (including 1 year and a custom date), and a Clear stale dialog by days, type and source.
- **Repeaters:** card list, Refresh status with the time of the last status, and Manage devices.
- **Settings tab** for message, reaction, date/time and node preferences, saved per browser.
- Many fixes for phones, layout and the map.

## 0.4.12-beta.38

- Header logo on one line (bubble, MESHCORE, HOME ASSISTANT CHAT), with HOME ASSISTANT CHAT large enough to read.

## 0.4.12-beta.37

- The panel header shows the MeshCore Chat logo instead of the plain "MeshCore Chat" title, at the same size.

## 0.4.12-beta.36

- New sidebar icon: a speech bubble with "MC HAC" in MeshCore-style lettering, instead of the walkie-talkie. It follows your theme's icon colours.
- New README banner with the same logo.

## 0.4.12-beta.35

- Repeaters: device cards and Manage devices are laid out in a row again (icon, name and details, status, ›) instead of stacked in the middle of a wide card.

## 0.4.12-beta.34

- Nodes: Clear stale is now a proper dialog. Any number of days (no 365 limit), tick which types (companions, repeaters, room servers, sensors) and which kinds (discovered, manually added, or both). It shows how many will be removed before you confirm.
- Nodes: the type filter lets you pick one, several or all types, for both the map and the list.
- Nodes: "Heard" filter adds 1 year and a custom "since a date" picker (also in Settings).

## 0.4.12-beta.33

- **Chat:** each message shows its **hash** (the MeshCore One id reactions use) after the hop count, for example `· #272jvvz7`. The message details show it too. For your own sent messages the exact send second isn't recorded, so the hash is an estimate and is marked `≈` / "(estimated)".
- **Contacts:** the **Unverified** badge clears the moment an advert or direct message arrives from that contact. It no longer waits until the next time you open the panel.
- **Contacts:** if adding a contact by hand fails, the stand-in entry is removed from the MeshCore integration's discovered list, and it isn't marked Unverified.

## 0.4.12-beta.32

### Reactions
- Reactions are always sent in **MeshCore One** format, which the MeshCore app developers have agreed to use until MeshCore supports reactions itself. The MeshCore Open and Plain sending options are gone. Settings → Reactions links to the [MeshCore One reactions guide](https://github.com/Avi0n/MeshCoreOne/blob/main/docs/Reactions.md). Reactions in other formats are still read.
- A reaction that arrives **before its message** (mesh routes differ) now attaches once the message turns up, instead of being lost. With the 😊 toggle on, it shows as "Name reacted 👍 · message not received yet" until then. New setting: **Show reactions to messages that haven't arrived**.
- New setting for channel messages that are just **@[Name] + one emoji**: Show as a message (default), Treat as a reaction, or Both.
- Quotes of reactions are worked out once and remembered, so busy chats scroll smoothly.

### Replies
- A reply only shows a quote when the guess can't really be wrong: exactly one message from that person among the previous 10, sent within 30 minutes. Otherwise there's no quote, as wadamesh does. Your own replies still always quote the exact message you picked.

### Contacts
- Contacts added from a code, link or key are marked **Unverified**, in Contacts, the chat list and the Nodes list. The mark clears when an advert or a direct message arrives from that key, because both prove the key's owner. Contacts added from an advert are trusted straight away.
- **Sensors** appear as their own group in Contacts and are counted on the Discovered tab (no Message button).
- "Recently heard" and "Longest ago" sort by each node's last advert on both tabs, and on the Nodes tab. Advert times far in the future (a firmware quirk) count as unknown and sort last.

### Chat list
- The Direct messages section shows **Loading…** until conversations have loaded. If loading fails, it says so, with **Retry** and **Show all contacts**, instead of an empty list. A brand-new radio with no conversations still shows "No conversations yet".

### Other
- The "Delete this reaction?" and "Couldn't delete" pop-ups use the panel's own dialogs instead of the browser's.
- Nodes map: the selected pin's ring is re-applied after the map moves or zooms, instead of every second.

## 0.4.12-beta.31

- **Chat:** removed **Contacts** from the ⋯ menu in direct messages.
- **Chat (phones):** **Delete chat** / **Clear chat history** now shows its confirmation popup when a conversation is open on a phone. Before, the popup only appeared on desktop, so on phones the option did nothing.

## 0.4.12-beta.30

- **Contacts → ＋ Add manually:** add someone your radio hasn't heard by pasting any of:
  - a **contact code** `<public key:type:name>`;
  - a **link** `meshcore://contact/add?…`;
  - a signed **advert** `meshcore://…` (the radio checks it and adds the contact, with its location);
  - a bare **64-character public key** (you give the name and type).

  The panel recognises what you pasted and shows what it found. Name and type can be edited before adding. Contacts added from a code, link or key go through the same path as **Add**, so the MeshCore integration creates their entity as usual.

## 0.4.12-beta.29

- **Repeaters:** a **⟳ Refresh status** button on every repeater, always available. It logs in if needed and asks the repeater for its current stats. It replaces "Log in and refresh", which only showed when stats were blank.
- **Repeaters:** a **Last status** line with the date and time (and how long ago) the repeater's stats last came in.

## 0.4.12-beta.28

- **Chat:** **React** is hidden on your own **unheard or failed** messages, with a note explaining why. Others may not have the message, so a reaction would have nothing to attach to. Resend or Delete instead. Reply was already hidden on your own messages.

## 0.4.12-beta.27

- **Nodes map:** the node details panel grows to fit its contents, so there's no scrollbar. It only scrolls if the map itself is shorter than the details.

## 0.4.12-beta.26

- **Nodes map:** fixed every pin jumping to the top left when a node was selected. The selected pin is now marked with a thick white ring and glow, drawn on top. Its size and position are left alone.
- **Nodes map:** the node details panel sits at the bottom left again, and is smaller.

## 0.4.12-beta.25

- **Nodes map:** the selected node's pin is bigger, with a white ring, and drawn on top of the others, so you can see which one the card is about.
- **Nodes map:** clicking a node opens its **full details** in a panel on the map instead of the small card. On desktop it's a column down the right; on phones it's the bottom half. The rest of the map stays visible and usable, and ✕ closes it.

## 0.4.12-beta.24

- **Chat:** delete your own **unheard or failed** messages. Tap the message, then **Delete** (next to Resend) and confirm. Unheard reactions get a **Delete** link on their "You reacted…" line. This removes the message from Home Assistant only, not from anyone who did receive it.

## 0.4.12-beta.23

- **Chat:** a **reactions toggle** (😊) in the conversation header shows reaction messages exactly as they were sent. Reactions still also appear as chips. It's a quick toggle, not a saved setting.
- **Settings → Reactions:** choose how you **send reactions**:
  - **MeshCore One** (default): SHA-256 hash, the exact message.
  - **MeshCore Open**: the short `r:hash:emoji` form.
  - **Plain**: `@[Name] 👍`, no hash, so it goes on their latest message.

  Each option shows its format and formula. Every format is understood when receiving, including plain `@[Name] 👍` on channels.
- **Chat:** **Reply** works only on a person's **newest** message. Replies don't say which message they answer, so other apps (MeshCore Open included) show them against the person's latest message. On older messages Reply is greyed out, and tapping it explains why.

## 0.4.12-beta.22

- **Chat:** a reply to a **reaction** now shows what was reacted to, for example "👍 reacted to SWALE-HV4: I'm considering pointing a beam…", instead of the raw reaction code. Tapping the quote jumps to that message. Reactions are hidden from the chat and shown as chips, so the old quote pointed at a message you couldn't find.

## 0.4.12-beta.21

- **Share window:** **Copy image** puts the QR code on the clipboard as a picture, ready to paste into another app. **Save image** downloads it as a PNG. Where a browser can't copy images, Copy image saves the picture instead.

## 0.4.12-beta.20

- **Contacts:** "Copy my contact" is **Share my contact** again. It now opens a **Share** window, as does **Share** in each contact's details:
  - a **QR code** to scan with a MeshCore app;
  - the **chat code**, which shows as a contact card when pasted into a chat on its own (Copy);
  - the **link** (`meshcore://contact/add?…`), which opens a MeshCore app to add the contact (Copy);
  - **Send to nearby radios**, which sends the advert once to radios in direct range, with no repeats.

## 0.4.12-beta.19

- **Contacts:** the sort menu now has **A–Z, Z–A, Recently heard and Longest ago**, on both the Contacts and Discovered tabs. Discovered is sorted on the server, so the order holds across every batch as you scroll.

## 0.4.12-beta.18

- **Contacts → Discovered:** loads 500 nodes at a time instead of 100.

## 0.4.12-beta.17

- **Contacts → Discovered:** no 500-node limit. The list loads in batches and fetches more as you scroll, with a **Load more** button as a fallback. The tab shows the full count.

## 0.4.12-beta.16

- **Contacts:** **Heard nearby** is now **Discovered**: every node your radio knows that isn't a contact, newest first, with no time filter.
- **Contacts:** "People" is now **Companions**. The Companions, Room servers and Repeaters headings collapse, and this browser remembers which are collapsed.
- **Contacts:** "Share my contact" is now **Copy my contact**, and "Share" is now **Copy contact**. Both copy the contact code.

## 0.4.12-beta.15

- **Contacts** is redesigned as a popup (full screen on phones):
  - Your own card at the top with **Share my contact**.
  - **Contacts** and **Heard nearby** tabs, each with a count.
  - Contacts are grouped into People, Room servers and Repeaters, sorted A–Z or by recently heard. Each row shows when they were last heard, the route and the distance, with 📍 if they've shared a location. 💬 opens the chat.
  - Heard nearby is filtered by how recently each node was heard, and has an **Add** button. Adding no longer opens a chat.
  - Tap anyone for details: Message (or Add), Show on map, Trace route, Share, their key, and Remove from radio (with a confirmation).
- The ＋ next to **Direct messages** is gone, because the Contacts pill does the same job.

## 0.4.12-beta.14

- **Chat list:** the **Contacts** pill sits on the **Direct messages** heading, next to its ＋. The channels gear sits on the **Channels** heading, next to its ＋.

## 0.4.12-beta.13

- **Chat (desktop):** direct messages show again. The desktop chat list never received the last-message previews (only the phone layout did), so every conversation looked empty. That hid them, and the previews and times were missing too.

## 0.4.12-beta.12

- **Chat:** the contacts button is now a labelled **Contacts** pill.
- **Chat:** Direct messages only lists conversations that have messages. Searching still finds every contact.
- **Chat:** the ⋯ in a conversation header has **Delete chat** (direct messages) or **Clear chat history** (channels), with a confirmation. This removes the stored messages from Home Assistant. The contact or channel stays.

## 0.4.12-beta.11

- **Chat:** a **Contacts** button next to the gear (and the ＋ by Direct messages) opens a **Contacts** panel:
  - **Your contacts**: tap one to message. ⋯ has Show on map (when it has a location), Trace route, Share contact (copies its contact code) and Remove from radio.
  - **Heard nearby**: **Add**, or **Message** to add and start a chat.
  - Search by name or key.
- **Chat:** the gear now only manages channels. Its contacts section has moved into the Contacts panel.

## 0.4.12-beta.10

- **Chat:** the ＋ next to **Direct messages** opens a **New message** picker. Choose one of your contacts, or a node heard nearby. Choosing a node you haven't added adds it to your radio and opens the chat. Search works by name or key.
- **Chat:** the ＋ next to **Channels** goes straight to channel management.
- **Chat:** **Show on map** is greyed out, with "(no location shared)", for contacts that haven't included a position in their adverts.

## 0.4.12-beta.9

- **Repeaters:** after logging in, **Log in and refresh** now asks the repeater for its status through the MeshCore integration, so battery, signal and traffic actually update.

## 0.4.12-beta.8

- **Phone app:** removed the empty strip under the bottom tab bar. The bar was adding the Android navigation bar's height as padding, even though the app already stops above it. It now uses Home Assistant's own safe-area value.

## 0.4.12-beta.7

- **Phone app:** the panel now measures the visible space and sizes itself to fit, so the bottom tab bar can't be scrolled up any more. CSS screen-height units were still too tall in the app.

## 0.4.12-beta.6

- **Chat list:** tap **Channels** or **Direct messages** to collapse that section. A collapsed section shows its unread count, or how many conversations it holds when nothing is unread. This browser remembers which sections are collapsed.

## 0.4.12-beta.5

- **Phone app:** the bottom tab bar no longer scrolls up and leaves an empty space below it. The panel now uses the screen's visible height.
- **Settings:** the page scrolls, so you can reach the bottom.

## 0.4.12-beta.4

- **My radio:** the page now has the same gap at the top as the other tabs. The General and Location cards are now as wide as the cards above and below them (the same fix applies on Repeaters).
- **My radio:** the Danger zone is gone. Rename Device has moved into the settings cog, next to Key Management and Reboot.

## 0.4.12-beta.3

- The Map tab is called **Nodes** again. A **Map | List** switch picks the view, and Map is the default.
- The "Heard" filter now applies to the list view too.
- Settings → Map is now Settings → Nodes.

## 0.4.12-beta.2

- **Repeaters:** a list of cards (status and when each was last heard). Tap one to open its page, with "‹ All devices" to go back. A **Manage devices** card opens the integration's options. When a repeater has no stats, **Log in and refresh** uses its saved password to ask for fresh status.
- **Map:** on desktop, a list of nodes sits beside the map. Clicking one centres the map on it. Clicking a node opens a small card with Message, Trace, Add and Details.
- **Map:** a "Heard" filter (any time, 24 hours, 7 days, 30 days) in the toolbar. Set its default in Settings → Map.
- **Chat:** a ⋯ menu in the conversation header. For channels: edit the channel and its region scope. For direct messages: Show on map, Trace route and Manage contacts. Both have Search.
- **My radio:** **Share my contact** shows a contact code and a link others can use to add you. A **Command…** button was also added.

## 0.4.12-beta.1

### New layout
- Five tabs, each with one job: **Chat**, **Map** (was Nodes), **My radio** (your companion radio's status, actions and settings), **Repeaters** (was Devices) and **Settings** (this panel's own preferences).
- On phones the tabs move to a bottom bar with icons. The Chat tab shows your total unread count.
- The panel remembers which tab you were on while the browser tab stays open.

### Chat list
- Separate **Channels** and **Direct messages** sections, with a search box and All / Unread.
- Each conversation shows its last message and how long ago it was sent ("Dave: anyone hearing Winterfield? · 2m"). Reactions, locations and contacts are summarised.
- Direct messages are sorted by most recent.
- Repeaters and room servers only appear once you've messaged them (searching still finds them).

### My radio
- Radio settings (frequency, bandwidth, spreading factor, coding rate, TX power, path hash) are behind an **Advanced radio settings** expander with a warning.
- Message, time and date preferences moved to the new Settings tab.

### Repeaters
- Flood advert, Sync clock and a new Command… button sit at the top of each repeater.
- When a repeater hasn't answered, a note explains why its stats are blank instead of showing dashes.

### Map
- One toolbar: search, which nodes (All / Added / Discovered), type, sort, and a ⋯ menu for Sync and Clear stale.

## 0.4.11

### Message menu
- Tapping a message opens a bottom sheet on phones and a panel beside the chat on desktop, with the same layout:
  - who sent it and the message;
  - Received date and time, then hops · SNR · RSSI (and, for your own messages, how many repeaters responded);
  - Reply / React / Copy / Message (and Route on phones). React opens the reaction buttons, so a stray tap can't send a reaction;
  - the message's reactions, Resend for your own unheard or failed messages, and the route map.
- No "time since" in the panel and no Details section: everything is shown.

### Added
- Shared locations show on a map in the chat, with a red drop pin, that you can drag and zoom. The expand button opens a large map with re-centre and "open in maps app" (your phone's maps app on phones, OpenStreetMap elsewhere). The send confirmation shows the map too.
- Route map: a "Larger map" button opens it big over the page (Esc or tap outside to close). The old ⤢ button is now a re-centre icon, as that's what it does.
- Your "You reacted…" line shows the reaction's delivery state (Repeated, Unheard…), with Resend when it wasn't heard. A resent reaction updates the same line.
- Received messages show their hop count next to the time ("5m · 7 hops").
- Settings → Messages: choose Message times (time since, clock time, or date and time), Clock (system default, 12 or 24 hour) and Date (system default, 24 Nov 2026, 24/11/2026, 11/24/2026 or 2026-11-24). Clock time adds the date for older days. Used under messages, in the message details and in search. Saved in this browser.

### Fixed
- Tapping the route no longer closes the message menu.
- Large location and route maps fill the whole box instead of only the top part.
- Dragging a location map in a message no longer fades the message.
- The + and emoji menus close when you tap or click anywhere outside them.
- Hovering the route map (markers and the dots on the line) shows the repeater name ("Tea-913") instead of a time.

## 0.4.10

### Fixed
- The Home Assistant phone apps kept running an old cached copy of the panel after updates. The panel's address now changes with each build, so apps load the new version after a restart.

### Contacts
- Share contact no longer sends straight away. The contact is attached to the box, like a location, so you can add a message and send when ready.
- Contacts sent with a message show as the message plus a contact card. A note explains that the MeshCore phone apps only show a card for a contact sent on its own.

### Reactions
- React with any emoji: ＋ after the quick reactions opens the emoji picker.
- Reactions you send leave a small line in the chat ("You reacted 👍 to Dave: “Test”"). Tap it to jump to the message. Other people's reactions don't add lines, to keep busy channels tidy.
- Message dialog: reactions show as a row of counts (👍 8 · 🔥 3 · 12 reactions). Tap one to see who sent it and when, newest first; long lists show 5 until "Show all". Your own reaction is outlined.

### Emoji picker
- Search by name or keyword ("thumbs", "radio", "red heart"); Enter picks the first result.
- The full Unicode set in its usual groups, after your recent emoji.
- Fits narrow phone screens: the picker widens the message dialog, the grid sizes its columns to the space, and it scrolls by touch. Names from unicode-emoji-json and keywords from emojilib (both MIT).

## 0.4.9

- Share location: tapping a device now shows it on the map first, with when it last updated and its accuracy. Choose "Use this location" to attach it, or Back.
- The location map shows your Home Assistant zones for reference.

## 0.4.8

- Share location → From a device now lists your own devices first: the trackers linked to your person in Home Assistant.
- Admins also get a collapsed "Other devices" section with everything else. Other users only see their own devices.

## 0.4.7

- Share location: "Pick on map" is now the first option.
- Fixed "Use this spot" doing nothing on Home Assistant 2026.10+ (the new map engine), and the map now starts on your home.

## 0.4.6

- Reactions now match the way MeshCore One and MeshCore Open actually do it, checked against their code and test vectors:
  - Sends MeshCore One's current format (`@[Name]👍` + hash on channels, `👍` + hash in DMs), which both apps read.
  - Reads MeshCore One's current and older formats, and MeshCore Open's `r:` reactions with its full emoji list.
  - The backend now keeps the sender radio's timestamp for received messages, which both apps' hashes use. Older messages fall back to a short time window.
  - Reactions that match no loaded message are hidden, as the apps do, rather than guessed onto the wrong message.

## 0.4.5

- Replies now show the message they answer, as a quote at the top of the bubble. Tap it to jump to the original.
- Your own replies show the @mention highlighted straight away.
- Emoji button in the message box: recent emoji first, then categories. Inserts where the cursor is.
- Reactions: tap a message and pick one of 👍 ❤️ 😂 🎉 👏 🔥. They show as chips under the message, and reactions from MeshCore One and MeshCore Open show too.
- "+" button: share a location (from a Home Assistant device with a position, or by picking a spot on the map) or a contact (including your own).
  - A location shows an amber strip in the box with a warning below it, warns if the spot is inside one of your zones, and asks you to confirm before sending. Any text you type becomes its caption.
- Shared locations and contacts show as cards, with Open map / Add contact.

## [0.4.4] - 2026-11-24

### Added

- **Replies show what you're replying to.** Reply now puts a "Replying to Dave · …" strip at the top of the message box instead of typing `@[Dave]` into it. ✕ or Esc cancels it. On air it's still sent as `@[Dave] your text`, the same as the MeshCore apps, and the byte counter includes that prefix.
- **Resend for unheard or failed messages.** Tap one of your messages marked Unheard or Failed and choose Resend. The dialog explains that an unheard message may still have been delivered out of your radio's range; on a channel, Resend asks you to confirm first, since others may already have it.

### Changed

- **New message box layout.** The text sits in a rounded box with a toolbar row underneath for the byte counter and Send button, with room for more buttons (emoji, attachments) to come. Notes such as "too long" appear below the box.

## [0.4.3] - 2026-11-24

### Added

- **"Keep channel messages trackable" setting** (Settings → Messages, on by default, saved per browser). Channel messages are limited to 155 bytes including your radio's name, as in MeshCore Chattx, so the repeats of every message you send can be detected. Turn it off to allow the firmware's full 160 bytes; messages over 155 then still show the "will show as Unheard" note. Direct messages keep 160 bytes either way.

## [0.4.2] - 2026-11-24

### Changed

- **The bytes-left counter sits under the message box**, on its own line with any note, instead of inside the box.
- **It counts the text exactly as typed**, so typing a space changes the count straight away. (Spaces at the ends are still trimmed when sending.)

## [0.4.1] - 2026-11-24

### Added

- **Bytes left in the send box.** A small counter shows how much more fits in the message, counted in bytes as the radio counts them (accented letters take 2, most emoji 4 or more). On a channel your radio's name and ": " count too. It turns amber under 20 and red when the message is too long, and Send is blocked until you shorten it, so a message is never refused or cut off. Channel messages long enough that their repeats can't be detected (over 155 bytes with your name) get a note that they'll show as Unheard.

### Security

- **Private channel keys are no longer sent to non-admin users.** The channel list included every channel's secret key for any logged-in Home Assistant user, so a non-admin could copy a private channel's key and read or post on it from their own radio. Keys now go to admins only, who are the only ones who can edit channels.

### Development

- CI now runs on this fork, and runs the backend tests (previously only the frontend was tested in CI). The frontend job also checks the committed panel bundle matches its source.
- `requirements_test.txt` includes `meshcore` and `pynacl`, without which the identity tests failed.
- Removed the `npm run lint` scripts, which had no ESLint configuration and did nothing.

## [0.4.0] - 2026-11-24

First release of this fork, maintained by kohkohwastaken. Based on MeshCore Chat 0.3.2 by Matt Wolter.

### Added

- **Nodes on a map.** A **Map** button on the Nodes tab shows every node with a known position on Home Assistant's own map, the same one as its Map dashboard, following your theme. Each node is labelled with its 2-character ID (the first byte of its public key, as it appears in message routes), with a border coloured by type. Nearby nodes group into a numbered circle; tap it to zoom in, or turn grouping off with the button on the map to see every node. Tap a node to open its details, with Trace, Add to Contacts and Message. The map shows the same nodes as the list, using the current filters and search, and keeps its view when the filters change.
- **A message's route on a map.** **Show Route on Map** in the message dialog draws the path from the sender, through the repeaters, to you, with the distance of each leg. Repeaters are matched to your contacts by their path prefix. When a message was heard over more than one path, each path has its own tab.
- **Type filter with "All".** The Clients / Repeaters / Room Servers / Sensors filter now also shows when **All** is selected, and it is kept when you switch between All, Added and Discovered, so you can for example show all repeaters.

The maps use Home Assistant's own map component (`ha-map`, the one behind its Map card), so they need Home Assistant 2026.10 or newer; on an older version the map area shows a short note, and the route's hop list and distances still work. No map data is fetched from outside Home Assistant. Route matching is ported, trimmed down, from [MeshCore Chattx](https://github.com/michalsiman/meshcore-ha-chattx) by Michal Šiman (MIT).

### Fixed

- **A conversation shows "1 new" for a message you already read.** When a message arrived while you were reading at the bottom of a conversation, it was not marked as read. After you switched to another conversation, the first one showed an unread badge for that message. Messages that arrive while you are at the bottom are now marked as read.

## [0.3.2] - 2026-11-13

This release makes MeshCore Chat work properly with meshcore-ha 3.x. It has fixes only, no new features.

### Tested with

- **meshcore-ha v3.0.5**, with the full test set. Also run against v3.0.4.
- **meshcore-ha v2.7.0 and v2.10.0**, with a smaller check only.
- **Home Assistant** 2025.6.0 and 2026.10.4 in tests, and 2026.11.1 on a live installation.
- **meshcore_py** 2.3.17.

### Requirements

These are the same as meshcore-ha v3.0.5 itself requires.

- Home Assistant 2025.6.0 or newer. This is a higher minimum than MeshCore Chat 0.3.1 had.
- meshcore-ha v2.7.0 or newer.
- MeshCore Chat installs no Python packages of its own. It uses two that meshcore-ha installs: `meshcore` (the meshcore_py library) 2.3.11 or newer, and `pynacl` 1.5.0 or newer.

### Fixed

- **Region list is empty on meshcore-ha 3.x (#50, #53).** The channel dialog now reads your regions from where meshcore-ha 3.x keeps them. Older meshcore-ha versions still work. Clearing the region list is respected. The same fix was offered in #54. Thanks to [@Poket-Jony](https://github.com/Poket-Jony).
- **Path Hash Mode always shows "1 byte".** Settings now reads the real value from the radio. If the radio does not answer, it shows "Unknown" and does not guess. Thanks to [@vharbich](https://github.com/vharbich) for [#49](https://github.com/mwolter805/meshcore-ha-chat/pull/49).
- **The panel breaks when the separate MeshCore card is also installed (#39).** Both used the same internal name for a page element. MeshCore Chat now uses its own name, so the two can be installed together.
- **Home Assistant warns about a deprecated device lookup (#45).** MeshCore Chat now uses the newer lookup, and looks devices up for the selected radio only.
- **Commands on meshcore-ha 3.x.** Commands now go through meshcore-ha's own command service. This keeps its permission checks, sends the command to the radio you selected, and shows its real error messages.
- **Identity import and regenerate on meshcore-ha 3.x.** An administrator can import or regenerate the radio's identity key again. MeshCore Chat waits for the radio to reconnect and checks that the new identity is the one that was requested. If the radio rejects the key, it is not rebooted.
- **Delivery status.** A delivered channel message keeps its status. "Collecting", "cannot be observed" and "no repeaters heard it" are now shown as three different states.
- **Failed sends.** If sending fails with an error, your text is kept so you can try again, and no other message is marked as failed by mistake.
- **Messages loading at the same time as status updates.** They no longer overwrite each other.
- **Direct messages from a sender with no name** now appear right away.
- **Too-long messages** are still refused, and your text is kept. They are never cut short or split without telling you.
- **Smaller fixes:** replies to remote commands go to the right radio, the node list refreshes after discovered contacts are cleared, and the CLI Console counter no longer appears among device readings.

### Maintenance

- The panel is now built with TypeScript 7 and a newer bundler. The panel file that ships is byte for byte the same as one built with the old tools.
- The automated checks on GitHub use newer versions of their tools.

### Known limitations

- If the radio is offline but the send call still returns normally, a message can stay "sending". meshcore-ha's failure event does not say which message failed, so MeshCore Chat cannot always tell.
- A message marked as failed in the panel, and its kept text, are remembered only until you reload the page.
- Identity import and regenerate, and saving every Path Hash Mode, were tested with a simulated radio. They were not tested on a real radio through a reboot.
- Not every combination of Home Assistant and meshcore-ha versions was tested. See "Tested with". meshcore-ha 2.x had only a smaller check; if you can, use meshcore-ha 3.0.5.

## [0.3.1] - 2026-06-24

### Fixed

- **Blank sidebar panel on older Android System WebViews (GitHub issue #22).** The panel bundle is now down-leveled at build time so it parses on browser engines back to roughly 2018 (Chrome / Android System WebView 64, Safari 12). The Lit 3 runtime ships ES2021 logical-assignment syntax (`??=`, `||=`, `&&=`) that an Android System WebView older than Chromium 85 cannot parse, which left the panel blank in the Home Assistant Android companion app while it rendered correctly in a desktop browser. The build now runs the assembled bundle through `@babel/preset-env` against an explicit `browserslist` floor; behavior on modern engines is unchanged and no new runtime polyfills are added.

## [0.3.0] - 2026-06-18

### Fixed

- **Device-config commands no longer report success on failure (GitHub issue #7).** Setting TX power, coordinates, radio parameters, or path-hash mode from the Settings tab now inspects each command's result: a firmware NACK or an error event surfaces a failure that names the setting that failed, the reason the device reported, and any settings already applied in that request, then stops — instead of silently reporting success while the radio was unchanged.
- **Storage hardening (GitHub issue #6).** A failed save of the message store, unread cursors, or channel scopes no longer risks silent message loss: save failures are caught and the affected conversations stay marked dirty for a passive retry, and message loads validate their on-disk shape and fall back to empty on corrupt data *without* overwriting the file. One aggregated error is logged per failed flush rather than a crash.
- **Channel add / edit / remove no longer fails after an upstream rename.** Saving a channel now calls the core integration's public `fetch_all_channel_info()`; the prior private method had been renamed upstream, which broke channel management with an `AttributeError`.
- **Editing a channel no longer regenerates a custom key.** The Edit Channel dialog now loads a channel's existing key, so changing a channel's region scope (or any other field) preserves a custom key instead of silently re-deriving it from the name — which had caused messages to stop decrypting across nodes.
- **Spurious error toast on contact add / remove.** Routed contact add/remove now treats a body-less OK from the core integration as success, so adding or removing a contact no longer shows an error even though the change took effect.

### Added

- **Per-channel region scope (GitHub issue #2).** Each channel can now be given a MeshCore region scope so sends are limited to that region, with an **All regions** option for an explicit global flood — matching the official app's "Set Scope". Received messages show the inbound scope (the region name, or an "all regions" badge for a global flood); the global label is derived by the panel itself from data the core integration already emits, so it works on a stock upstream install. Requires core meshcore-ha v2.7.0+ and companion firmware v1.10.0+ (see Compatibility).
- **Rich companion device card.** The Settings-tab companion card now renders the same hero tiles managed repeaters/clients get — battery (or USB/mains), signal (RSSI · SNR), radio activity, and message sent/received counts — plus a diagnostics sensor table (noise floor, TX queue), the radio fault flags (Packet Pool / CAD Timeout / RX-Start Timeout) shown as OK/Detected rows, and a 48-hour message-rate graph. The radio-activity tile is a lifetime average of the companion's cumulative TX/RX airtime over uptime (the companion exposes raw airtime rather than the windowed utilisation a repeater reports), and the Messages Received tile annotates the RX error rate from `recv_errors`. The tiles self-hide when their entities are absent, so the card is unchanged unless **Self Diagnostics** is enabled in the upstream meshcore integration.
- **Command dialog improvements.** The Issue Command dialog now shows human-readable values, a live device-response feed, and a distinct "login not confirmed" state; v1.16 firmware command-dialog updates are included.
- **Message-rate chart tooltip** and composer polish in the chat tab.

### Security

- **Disclosure policy and posture doc.** Added `SECURITY.md` (private vulnerability reporting via GitHub, coordinated-disclosure terms, and a Home Assistant trust-model scope note) and `docs/security-posture.md` documenting the threat model and trust boundaries — Lit auto-escaping at the render layer, the admin gate on every device- and config-changing WebSocket command, schema validation, and on-disk message persistence.
- **Automated security scanning.** Added CodeQL (Python + TypeScript), OpenSSF Scorecard, and Dependabot, with a Security section and status badges in the README. All workflow actions are pinned to commit SHAs.

### Compatibility

- **Home Assistant 2024.12+** — unchanged.
- **Core meshcore-ha integration floor raised to v2.7.0** (from v2.6.0). The region scope selector and "All regions" option rely on the message `scope` argument and inbound `region_scope` / `flood_scope` fields added to the core integration in v2.7.0 (released 2026-05-31); the rest of the release works on the prior floor.
- **Companion firmware v1.10.0 or newer** is required for the region scope feature — MeshCore flood-scope support landed in companion firmware v1.10.0.
- **No migration.** Channel keys, stored messages, unread cursors, and saved channel scopes are preserved across the upgrade.

## [0.2.1] - 2026-05-16

### Fixed

- **Custom channel keys (GitHub issue #1).** The "Custom Key" field in
  the Add Channel dialog now correctly accepts a 32-character hex
  string (16 bytes, AES-128) — matching the MeshCore protocol's
  channel-key size and the meshcore_py SDK's validation. Previously
  the field required 64 hex characters and the backend silently
  truncated the input to the first 16 bytes, which meant users
  pasting a normal MeshCore channel key were blocked at validation,
  and users who padded their key to 64 chars only had its first half
  programmed on the radio. Backward compatibility note: channels
  already configured under the prior UI continue to work as-is on
  the radio; re-entering the same key elsewhere now requires only
  the first 32 hex characters of whatever was originally typed.

- **Unread badge clearing on channel re-entry.** When clicking back into
  a busy channel with unread messages exceeding one viewport, the badge
  no longer disappears prematurely and the viewport now lands at the
  unread divider (not at the conversation tail). The fix landed in two
  layers across two commits: the first removed an active-entity-zero
  heuristic in the badge state, added `overflow-anchor: none` to the
  chat container, and gated mark-read during the post-switch scroll;
  the second simplified those gates by blocking the underlying race —
  lazy-load-older firing on the synthetic scroll event that follows
  Lit's re-render after `_fetchAroundAnchor`, before
  `_doScrollWithRetry` positions the divider. Now mark-read fires
  reliably when the user can see the latest message (small or
  fully-visible-unread conversations) and stays when the tail is
  below viewport (long-history channel re-entry).

- **Unread divider** no longer renders when only outgoing groups follow
  the anchor — fixes a divider-projection inconsistency surfaced during
  multi-entry switching tests.

### Refactored

- **UnreadController architecture (Phases 2-4).** The frontend's unread
  state is now consolidated in a single panel-owned `UnreadController`.
  Phase 2 introduces the controller and migrates the badge data
  subscription. Phase 3 moves the per-conversation read-progress state
  machine into the controller (anchor, grace window, post-switch timer,
  dedup guard). Phase 4 centralizes the "↓ N new" pill label and the
  `cursorAtTail` query.

### CI

- **Validate workflow** now skips on non-canonical repos via a
  `github.repository` guard, eliminating spurious HACS-validation
  failures on the private dev mirror.

### Compatibility

Same Home Assistant version floor as 0.2.0 (HA 2024.12+); same
core integration version floor (meshcore-ha v2.6.0+).

## [0.2.0] - 2026-05-09

First tagged release. Active development continues; treat this as an early preview, not a stable LTS.

### Security audit complete

A pre-public-release audit landed for this version:

- **Admin gate on 15 destructive WebSocket handlers** (b45cfc8). Non-admin HA users can no longer wipe channel keys, regenerate the companion identity, reconfigure the radio, or issue commands to managed repeaters. See [INSTRUCTIONS.md → Permissions](./INSTRUCTIONS.md#permissions) for the full list.
- **XSS hardening** (58454b8). Mention rendering escapes HTML instead of using `unsafeHTML`; regression test covers the previous attack vector.
- **Identity-dialog hardening** (21e5454). Hex validation on key fields; IMPORT flow requires typed confirmation.

### What's in 0.2.0

- Sidebar chat panel with channels, DMs, contact list, and per-message route popups (hops, SNR, RSSI, exact receive timestamp).
- Persistent message store (default 90-day / 500-msg per conversation, configurable to 1–365 days / 50–5000 msgs).
- Cross-conversation date-range search.
- Unread-count cursor — survives reloads, gates auto-mark-read on user engagement, refreshes on entry switch.
- Devices tab — per-device sensor tiles (SNR, RSSI, airtime, battery), neighbor tables, quick-action buttons, Issue Command, Reboot, Start OTA Update.
- Nodes tab — full network discovery view, filterable by Added / Discovered and by node type, with last-heard sort and stale-record cleanup.
- Settings tab — radio configuration (TX power, frequency, bandwidth, spreading factor, coding rate, path-hash mode), rename, location, Key Management.
- Trace dialog with Discover, Select repeaters, and Enter path modes.

### Requirements

- Home Assistant **2024.12** or newer.
- Core [meshcore-ha](https://github.com/meshcore-dev/meshcore-ha) integration **v2.6.0** or newer (released 2026-04-27). 0.2.0 of the chat companion calls the structured query services (`meshcore.get_contacts`, `meshcore.trace`) introduced in 2.6.0.

### Installation

Via HACS — see the [README's Installation section](./README.md#installation). After install, restart HA and add the integration from **Settings → Devices & Services → Add Integration → MeshCore Chat**.

### Known issues

- The **Discover** trace mode (flood path discovery) sometimes silently drops on multi-hop routes. If a Discover trace fails, switch to **Select repeaters** or **Enter path** in the trace dialog to specify the route explicitly.

### Upgrading

First tagged release — no migration. If you've been tracking `main` via HACS, switch HACS to track tagged releases and pin v0.2.0.
