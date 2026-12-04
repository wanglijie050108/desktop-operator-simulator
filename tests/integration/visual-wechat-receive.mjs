import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repositoryRoot = new URL("../../", import.meta.url);
const timeoutMs = 20_000;
const agentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const identityKeyHex = "a1".repeat(32);
const conversationLabel = "VisualSpikeFriend";
const expectedConversationId = `hmac-sha256:${createHmac("sha256", Buffer.from(identityKeyHex, "hex")).update(`conversation\0${conversationLabel}`).digest("hex")}`;
const expectedSenderId = `hmac-sha256:${createHmac("sha256", Buffer.from(identityKeyHex, "hex")).update(`sender\0${conversationLabel}`).digest("hex")}`;

async function reservePort() {
  const server = createTcpServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to reserve a TCP port");
  }
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function waitFor(description, operation) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await operation();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `Timed out waiting for ${description}${lastError instanceof Error ? `: ${lastError.message}` : ""}`,
  );
}

async function stopProcess(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    let signalled = false;
    if (process.platform === "win32" && child.pid !== undefined) {
      signalled =
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
          .status === 0;
    }
    if (!signalled) {
      signalled = child.kill("SIGTERM");
    }
    if (signalled) {
      await exited;
    }
  }
  child?.stdout?.destroy();
  child?.stderr?.destroy();
}

const visionRequests = [];
const visionServer = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      visionRequests.push(JSON.parse(body));
      const responsePayload = {
        choices: [
          {
            message: {
              content: JSON.stringify({
                conversationTitle: conversationLabel,
                messages: [
                  {
                    positionIndex: 0,
                    senderRole: "self",
                    text: "【HOS-VACK】历史回复不应被当成新指令",
                  },
                  {
                    positionIndex: 1,
                    senderRole: "peer",
                    text: "#助手 问AI：请解释视觉接收闭环",
                  },
                ],
              }),
            },
          },
        ],
        usage: { completion_tokens: 20, prompt_tokens: 80 },
      };
      const json = JSON.stringify(responsePayload);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(json);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => visionServer.listen(0, "127.0.0.1", resolve));
const visionPort = visionServer.address().port;

const directory = await mkdtemp(join(tmpdir(), "hos-visual-wechat-"));
const databasePath = join(directory, "automation.db");
const serverPort = await reservePort();
const baseUrl = `http://127.0.0.1:${serverPort}`;

let serverProcess;
let pythonProcess;
const serverOutput = [];
const pythonOutput = [];

try {
  serverProcess = spawn("node", ["apps/control-server/dist/server.js"], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      AGENT_HEARTBEAT_INTERVAL_MS: "1000",
      DATABASE_PATH: databasePath,
      HOS_DISABLE_DOTENV: "1",
      SERVER_HOST: "127.0.0.1",
      SERVER_PORT: String(serverPort),
      TRUSTED_SENDER_IDS: expectedSenderId,
      VISION_API_BASE: `http://127.0.0.1:${visionPort}/v1`,
      VISION_API_KEY: "test-vision-key",
      VISION_MODEL: "fake-vision-v1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [serverProcess.stdout, serverProcess.stderr]) {
    stream.on("data", (chunk) => serverOutput.push(chunk.toString()));
  }

  await waitFor("Control Server health", async () => {
    const response = await fetch(`${baseUrl}/health`);
    return response.ok ? true : undefined;
  });

  const pythonScript = `
import asyncio, io
from PIL import Image, ImageDraw
from desktop_agent.client import AgentClient
from desktop_agent.config import AgentOptions
from desktop_agent.execution import CommandDispatcher, PlaceholderDesktopActionExecutor
from desktop_agent.protocol import AgentCapability
from desktop_agent.wechat_ingress import IdentityHasher, WeChatMessageEncoder, WeChatMessagePump
from desktop_agent.wechat_visual_source import ControlServerVisualExtractor, WeChatVisualMessageSource
from desktop_agent.windows_executor import WindowTarget

def make_png():
    img = Image.new("RGB", (900, 700), (245, 245, 245))
    d = ImageDraw.Draw(img)
    d.rectangle((0, 0, 234, 700), fill=(230, 230, 230))
    d.rectangle((280, 110, 560, 170), fill=(255, 255, 255), outline=(210, 210, 210))
    d.rectangle((580, 200, 860, 260), fill=(149, 236, 105))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()

class SyntheticBackend:
    def __init__(self):
        self._png = make_png()
    def find_window(self, process_name, title_contains):
        return WindowTarget(handle=1, process_id=2, process_name=process_name, title="Weixin")
    def capture_window_png(self, target):
        return self._png

async def main():
    options = AgentOptions(
        server_url="${baseUrl.replace("http://", "ws://")}/ws/agent",
        agent_id=AgentOptions.from_environment({"AGENT_ID": "${agentId}"}).agent_id,
        name="visual-integration-agent",
        capabilities=(AgentCapability.WECHAT_READ,),
        windows_automation_enabled=True,
        allowed_processes=frozenset({"weixin.exe"}),
        wechat_ingress_enabled=True,
        wechat_ingress_mode="visual",
        control_server_http_url="${baseUrl}",
        identity_key=bytes.fromhex("${identityKeyHex}"),
    )
    extractor = ControlServerVisualExtractor("${baseUrl}")
    source = WeChatVisualMessageSource(
        SyntheticBackend(),
        extractor,
        expected_conversation="${conversationLabel}",
    )
    encoder = WeChatMessageEncoder(IdentityHasher(options.identity_key))
    pump = WeChatMessagePump(source, encoder, poll_interval=0.2)
    client = AgentClient(options, CommandDispatcher(PlaceholderDesktopActionExecutor()), message_pump=pump)
    stop = asyncio.Event()
    task = asyncio.create_task(client.run(stop))
    await asyncio.sleep(1.5)
    stop.set()
    await task

asyncio.run(main())
`;

  pythonProcess = spawn(
    "uv",
    ["run", "--directory", "apps/desktop-agent-python", "python", "-c", pythonScript],
    {
      cwd: repositoryRoot,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  for (const stream of [pythonProcess.stdout, pythonProcess.stderr]) {
    stream.on("data", (chunk) => pythonOutput.push(chunk.toString()));
  }

  const tasks = await waitFor("visual task creation", async () => {
    const response = await fetch(`${baseUrl}/api/v1/tasks`);
    if (!response.ok) {
      return undefined;
    }
    const items = await response.json();
    return Array.isArray(items) && items.length === 1 ? items : undefined;
  });

  await new Promise((resolve) => {
    if (pythonProcess.exitCode !== null) {
      resolve();
    } else {
      pythonProcess.once("exit", resolve);
    }
  });

  if (pythonProcess.exitCode !== 0) {
    throw new Error(
      `Python visual runner exited ${String(pythonProcess.exitCode)}: ${pythonOutput.join("")}`,
    );
  }

  const task = tasks[0];
  if (task.type !== "AI_QUESTION") {
    throw new Error(`Expected AI_QUESTION task, got ${String(task.type)}`);
  }
  if (task.request.conversationId !== expectedConversationId) {
    throw new Error("Task conversationId did not match expected HMAC");
  }
  if (task.request.question !== "请解释视觉接收闭环") {
    throw new Error(`Unexpected question: ${String(task.request.question)}`);
  }
  if (visionRequests.length !== 1) {
    throw new Error(
      `Expected frame-diff gate to call vision once, called ${String(visionRequests.length)} times`,
    );
  }

  console.log(
    JSON.stringify({
      result: "passed",
      taskId: task.id,
      taskType: task.type,
      visionCalls: visionRequests.length,
    }),
  );
} catch (error) {
  console.error("DIAGNOSTIC visionRequests:", visionRequests.length);
  console.error("DIAGNOSTIC pythonOutput:", pythonOutput.join(""));
  console.error("DIAGNOSTIC serverOutput:", serverOutput.join(""));
  throw error;
} finally {
  await stopProcess(pythonProcess);
  await stopProcess(serverProcess);
  await new Promise((resolve) => visionServer.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
