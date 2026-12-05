import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repositoryRoot = new URL("../../", import.meta.url);
const timeoutMs = 35_000;
const agentId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const identityKeyHex = "c3".repeat(32);
const conversationLabel = "ShoppingClosedLoopFriend";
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
const mockVisionServer = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      visionRequests.push(JSON.parse(body));
      const callNo = visionRequests.length;
      let content;
      if (callNo === 1) {
        content = JSON.stringify({
          conversationTitle: conversationLabel,
          messages: [
            { positionIndex: 0, senderRole: "peer", text: "#助手 搜索 100元以内的台灯，选1款" },
          ],
        });
      } else if (callNo === 2 || callNo === 3) {
        content = JSON.stringify({
          conversationTitle: conversationLabel,
          messages: [
            { positionIndex: 0, senderRole: "peer", text: "#助手 搜索 100元以内的台灯，选1款" },
            {
              positionIndex: 1,
              senderRole: "peer",
              text: "#助手 搜索 200元以内的无线鼠标，选3款，优先静音",
            },
          ],
        });
      } else {
        content = JSON.stringify({
          conversationTitle: conversationLabel,
          messages: [
            {
              positionIndex: 0,
              senderRole: "peer",
              text: "#助手 搜索 200元以内的无线鼠标，选3款，优先静音",
            },
            { positionIndex: 1, senderRole: "self", text: "已完成" },
          ],
        });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: { completion_tokens: 24, prompt_tokens: 80 },
        }),
      );
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

const fixtureHtml = await readFile(
  new URL("../fixtures/shopping-page-fixture.html", import.meta.url),
  "utf8",
);
const shoppingFixtureServer = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(fixtureHtml);
});

await new Promise((resolve) => mockVisionServer.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => shoppingFixtureServer.listen(0, "127.0.0.1", resolve));
const visionPort = mockVisionServer.address().port;
const shoppingPort = shoppingFixtureServer.address().port;

const directory = await mkdtemp(join(tmpdir(), "hos-visual-shopping-loop-"));
const databasePath = join(directory, "automation.db");
const artifactDir = join(directory, "artifacts");
const shoppingProfileDir = join(directory, "shopping-profile");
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
      ALLOWED_SHOPPING_DOMAINS: "suning.fixture.test",
      DATABASE_PATH: databasePath,
      ENABLE_DESKTOP_CHAT_REPLY: "true",
      HOS_DISABLE_DOTENV: "1",
      SERVER_HOST: "127.0.0.1",
      SERVER_PORT: String(serverPort),
      SHOPPING_ADAPTER_VERSION: "shopping-fixture-v1",
      SHOPPING_BYPASS_PROXY: "true",
      SHOPPING_HEADLESS: "true",
      SHOPPING_PROFILE_DIR: shoppingProfileDir,
      SHOPPING_SITE: "suning",
      SHOPPING_URL: `http://127.0.0.1:${String(shoppingPort)}/`,
      TRUSTED_SENDER_IDS: expectedSenderId,
      VISION_API_BASE: `http://127.0.0.1:${String(visionPort)}/v1`,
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
import asyncio, io, json
from pathlib import Path
from PIL import Image, ImageDraw
from desktop_agent.client import AgentClient
from desktop_agent.config import AgentOptions
from desktop_agent.execution import CommandDispatcher
from desktop_agent.protocol import AgentCapability
from desktop_agent.wechat_ingress import IdentityHasher, WeChatMessageEncoder, WeChatMessagePump
from desktop_agent.wechat_visual_source import (
    ControlServerVisualExtractor,
    VisualWeChatReplyHelper,
    WeChatVisualMessageSource,
)
from desktop_agent.windows_executor import ElementBounds, WindowsDesktopActionExecutor, WindowTarget

def make_layout_png(composer_ratio: float, include_reply: bool = False) -> bytes:
    w, h = 1000, 800
    img = Image.new("RGB", (w, h), (245, 245, 245))
    d = ImageDraw.Draw(img)
    d.rectangle((0, 0, 280, h), fill=(235, 235, 235))
    d.rectangle((280, 0, 281, h), fill=(215, 215, 215))
    d.rectangle((282, 0, w, 64), fill=(240, 240, 240))
    d.rectangle((282, 64, w, 65), fill=(215, 215, 215))
    cy = round(h * composer_ratio)
    d.rectangle((282, cy, w, h), fill=(248, 248, 248))
    d.rectangle((282, cy, w, cy + 1), fill=(215, 215, 215))
    d.rectangle((320, 120, 620, 190), fill=(255, 255, 255))
    if include_reply:
        d.rectangle((560, 240, 920, 320), fill=(149, 236, 105))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()

class SyntheticShoppingClosedLoopBackend:
    def __init__(self):
        self.frames = [
            make_layout_png(0.80, False),
            make_layout_png(0.76, False),
        ]
        self.reply_frame = make_layout_png(0.80, True)
        self.poll_idx = 0
        self.sent_replies = []

    def find_window(self, process_name, title_contains):
        return WindowTarget(handle=1, process_id=2, process_name="weixin", title="微信")

    def list_process_windows(self, process_name):
        return (self.find_window(process_name, None),)

    def activate(self, target):
        return None

    def is_foreground(self, target):
        return True

    def window_bounds(self, target):
        return ElementBounds(left=100, top=100, width=1000, height=800)

    def capture_window_png(self, target):
        if self.sent_replies:
            return self.reply_frame
        idx = min(self.poll_idx, len(self.frames) - 1)
        self.poll_idx += 1
        return self.frames[idx]

    def send_chat_text(self, target, text):
        raise AssertionError("UIA send should not run in visual mode")

    def read_conversation_title(self, target):
        raise AssertionError("UIA title should not run in visual mode")

    def send_chat_text_at_point(self, target, point, text):
        self.sent_replies.append({"x": point.x, "y": point.y, "text": text})

    def release_inputs(self):
        return None

    def locate_control(self, target, locator): raise NotImplementedError
    def display_profile(self): raise NotImplementedError
    def cursor_position(self): raise NotImplementedError
    def mouse_move(self, point): pass
    def mouse_click(self, point, *, button, click_count): pass
    def mouse_scroll(self, point, *, vertical_delta): pass
    def mouse_drag(self, start, end, *, button): pass
    def set_clipboard_text(self, text): pass
    def send_keys(self, keys): pass
    def capture_window(self, target, destination): pass
    def window_wrapper(self, target): return None

async def main():
    backend = SyntheticShoppingClosedLoopBackend()
    key = bytes.fromhex("${identityKeyHex}")
    hasher = IdentityHasher(key)
    options = AgentOptions(
        server_url="${baseUrl.replace("http://", "ws://")}/ws/agent",
        agent_id=AgentOptions.from_environment({"AGENT_ID": "${agentId}"}).agent_id,
        name="visual-shopping-loop-agent",
        capabilities=(
            AgentCapability.INPUT,
            AgentCapability.MOUSE,
            AgentCapability.CLIPBOARD,
            AgentCapability.SCREENSHOT,
            AgentCapability.WECHAT_READ,
            AgentCapability.WECHAT_SEND,
        ),
        windows_automation_enabled=True,
        allowed_processes=frozenset({"weixin.exe"}),
        wechat_ingress_enabled=True,
        wechat_ingress_mode="visual",
        wechat_send_enabled=True,
        wechat_send_mode="visual",
        control_server_http_url="${baseUrl}",
        identity_key=key,
        artifact_directory=Path(r"${artifactDir}"),
    )
    extractor = ControlServerVisualExtractor("${baseUrl}")
    source = WeChatVisualMessageSource(
        backend,
        extractor,
        incremental_only=True,
        skip_initial_messages=True,
    )
    encoder = WeChatMessageEncoder(hasher)
    pump = WeChatMessagePump(source, encoder, poll_interval=0.25)
    executor = WindowsDesktopActionExecutor(
        backend,
        allowed_processes=frozenset({"weixin.exe"}),
        artifact_directory=Path(r"${artifactDir}"),
        wechat_process_name="Weixin.exe",
        conversation_identifier=lambda label: hasher.identifier("conversation", label),
        wechat_send_mode="visual",
        visual_reply_helper=VisualWeChatReplyHelper(extractor),
    )
    client = AgentClient(options, CommandDispatcher(executor), message_pump=pump)
    stop = asyncio.Event()
    task = asyncio.create_task(client.run(stop))
    deadline = asyncio.get_running_loop().time() + 18.0
    while not backend.sent_replies and asyncio.get_running_loop().time() < deadline:
        await asyncio.sleep(0.25)
    await asyncio.sleep(1.0)
    stop.set()
    await task
    print("SENT_JSON:" + json.dumps(backend.sent_replies, ensure_ascii=False))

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

  const tasks = await waitFor("shopping closed-loop task SUCCEEDED", async () => {
    const response = await fetch(`${baseUrl}/api/v1/tasks`);
    if (!response.ok) {
      return undefined;
    }
    const items = await response.json();
    if (!Array.isArray(items) || items.length !== 1 || items[0].state !== "SUCCEEDED") {
      return undefined;
    }
    return items;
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
      `Python shopping closed-loop runner exited ${String(pythonProcess.exitCode)}: ${pythonOutput.join("")}`,
    );
  }

  const detailResponse = await fetch(`${baseUrl}/api/v1/tasks/${tasks[0].id}`);
  const detail = await detailResponse.json();
  if (detail.type !== "PRODUCT_SEARCH") {
    throw new Error(`Expected PRODUCT_SEARCH task, got ${String(detail.type)}`);
  }
  if (detail.request.conversationId !== expectedConversationId) {
    throw new Error("Closed-loop conversationId did not match expected HMAC");
  }
  if (!detail.steps.every((step) => step.state === "SUCCEEDED")) {
    throw new Error(`Expected all task steps SUCCEEDED, got ${JSON.stringify(detail.steps)}`);
  }
  if (
    !Array.isArray(detail.result?.products) ||
    detail.result.products.length !== 3 ||
    detail.result.products.some((item) => item.price > 200) ||
    detail.result.products.some(
      (item) => !String(item.url).startsWith("https://product.suning.fixture.test/"),
    )
  ) {
    throw new Error(`Unexpected ranked products: ${JSON.stringify(detail.result)}`);
  }

  const allPythonOut = pythonOutput.join("");
  const sentLine = allPythonOut.split(/\r?\n/).find((line) => line.startsWith("SENT_JSON:"));
  if (sentLine === undefined) {
    throw new Error(`Missing SENT_JSON output: ${allPythonOut}`);
  }
  const sentReplies = JSON.parse(sentLine.slice("SENT_JSON:".length));
  if (sentReplies.length !== 1) {
    throw new Error(`Expected exactly 1 reply sent, got ${String(sentReplies.length)}`);
  }
  if (
    !sentReplies[0].text.includes("无线鼠标") ||
    !sentReplies[0].text.includes("https://product.suning.fixture.test/") ||
    sentReplies[0].text.includes("599.00")
  ) {
    throw new Error(`Unexpected shopping reply text: ${String(sentReplies[0].text)}`);
  }

  console.log(
    JSON.stringify({
      result: "passed",
      taskId: detail.id,
      state: detail.state,
      productsReturned: detail.result.products.length,
      visionCalls: visionRequests.length,
      repliesSent: sentReplies.length,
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
  await new Promise((resolve) => mockVisionServer.close(resolve));
  await new Promise((resolve) => shoppingFixtureServer.close(resolve));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(
    () => undefined,
  );
}
