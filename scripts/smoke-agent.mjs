import { Agent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";

const faux = fauxProvider({ tokensPerSecond: 500 });
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();

faux.setResponses([fauxAssistantMessage("pi agent loop is alive.")]);

const agent = new Agent({
  initialState: { systemPrompt: "You are a test.", model },
  streamFn: models.streamSimple.bind(models),
});

let text = "";
agent.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    text += event.assistantMessageEvent.delta;
  }
});

await agent.prompt("ping");
console.log(text);
