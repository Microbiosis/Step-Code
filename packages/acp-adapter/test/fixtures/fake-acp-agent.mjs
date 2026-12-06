import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";

if (process.env.ACP_FIXTURE_PID_FILE) writeFileSync(process.env.ACP_FIXTURE_PID_FILE, String(process.pid));
if (process.env.ACP_FIXTURE_ENV_FILE) writeFileSync(process.env.ACP_FIXTURE_ENV_FILE, JSON.stringify(process.env));

const app = agent({ name: "fixture-agent" });
app.onRequest(methods.agent.initialize, async () => ({ protocolVersion: 1, agentCapabilities: {} }));
app.onRequest(methods.agent.session.new, async () => ({ sessionId: "fixture-session" }));
app.onRequest(methods.agent.session.prompt, async (ctx) => {
	const text = ctx.params.prompt
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join(" ");
	process.stderr.write("fixture diagnostic\n");
	await ctx.client.notify(methods.client.session.update, {
		sessionId: "fixture-session",
		update: {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: `echo:${text}` },
		},
	});
	return { stopReason: "end_turn" };
});

const input = Readable.toWeb(process.stdin);
const output = Writable.toWeb(process.stdout);
app.connect(ndJsonStream(output, input));
