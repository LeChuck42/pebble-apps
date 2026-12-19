# Paseo for Pebble

In Paseo on your computer, open Relay and copy the pairing link. In the Pebble Android app, open the Paseo plugin’s settings, paste the link or the code after `#offer=`, then tap **Pair**. If you set a daemon password, enter it under **Options** first.

## Continue a chat

Enable the Paseo actions in Index. Try “Send a message to the Website checkout chat. Does the fix cover guest orders?” Only the question goes to the existing agent. Read its reply in Paseo. A busy agent can queue the message.

Index calls `list_paseo_chats` and selects an exact `chat_id` for `send_paseo_message`. The lookup includes named, non-archived foreground chats in active workspaces. Index can receive chat titles, IDs, project and workspace names, and activity timestamps. A strong name match narrows the list. Otherwise Index can see the full active directory to handle transcription differences. The lookup excludes conversation text and file paths.

The plugin checks the selected ID again before sending. A stale ID stops delivery. If the connection drops, check the chat before trying again.

## Start a job

Enable Paseo actions in Index. Try “Start a coding job to fix the login form.” The Index agent chooses the tool. “Start a new job” and “create a new task” with a project or coding request are also cues. Other plugins can claim generic phrases.

Index first calls `list_paseo_workspaces` over the encrypted relay. The model receives active workspace IDs, project and workspace names, status, pin and default flags, and last activity. These names and timestamps can be sent to the Index model even for a job without a named destination. The directory excludes paths, agent conversations, and pairing credentials.

Index uses the spoken name and meaning of the request to select a workspace, favoring the most recent activity for ties. It passes the exact ID to `create_paseo_task`. The plugin checks the ID against a fresh directory before starting an agent. A missing or invalid selection from a stale directory cannot redirect the job to a different workspace.

## Direct routing

For a dedicated shortcut, open Index settings, select **Double click & hold**, expand **Other agents**, and choose **Paseo**. If you updated the plugin and Paseo is missing, restart the Pebble app. Say the workspace name and the request, or set a default workspace in plugin settings. To continue an existing chat, say “Message the checkout chat. Does the fix cover guest orders?” The shortcut matches the spoken name locally and uses recent activity to break ties. Other requests start a fresh agent. This shortcut sends the transcript directly to the plugin and skips the Index model.

- **Preview destination** checks local matching without calling the Index model or starting a job. Index can choose differently. **Start test job** uses the same routing with a fixed test prompt.
- **Workspaces** lists active workspaces by Paseo status. Pinned items appear once at the top. Search filters both project and workspace names. **Refresh** reloads the list.
- Choose **Set default** for a shared project. This saves the workspace ID on this phone. Tap **Default** to clear it. The separate default under **Options** applies to unnamed jobs.
- The plugin matches workspace names ignoring spacing and punctuation. The plugin tolerates small transcription errors in a named destination. If an explicit destination cannot be matched, it stops without starting an unrelated job. Within a named project it also checks distinctive words in workspace titles. When several workspaces match equally well, the most recently active match wins. The plugin uses the later of Paseo activity and the last user message. An unnamed job without a saved default also goes to the most recently active workspace. The receipt names the destination.
- For a project alone, the plugin uses a saved project default, a sole workspace, or a unique general workspace. If the only alternatives are completed workspaces named after the project in the same folder, it picks the unfinished one. Pins affect list order only. Done workspaces remain available by name.
- Paseo keeps composer preferences on the client. The plugin uses the newest active agent’s provider, model and reasoning level in that workspace. Empty workspaces use the fallback agent (Claude by default). **Default access** starts at **Auto** for supported providers, including Claude and Codex. Tap it to switch to **Provider default**. Unsupported providers use their own defaults. Auto can still request approval. Changes apply only to new agents.
- Read replies in Paseo. If the connection drops after submission, check Paseo before trying again.
- The plugin uses Paseo v2 offers for `relay.paseo.sh` over TLS and requires protected end-to-end encryption. Keep the link private. **Disconnect** clears the plugin’s secure storage entry. It does not revoke copies of the link.
- The plugin requires Web Crypto and UTF-8 encoders in the host. Tested on Android. Pebble owns request timeouts. Its JS runtime lacks timers, so the plugin sends one handshake per connection.

From this directory run `npm ci && npm test` to build the JS bundle and run tests. Package with `python3 ../scripts/pack-plugin-pbw.py .` from here or `python3 scripts/pack-plugin-pbw.py paseo` from the repository root.
