import Anthropic from '@anthropic-ai/sdk';
import type { Firestore } from 'firebase-admin/firestore';
import type { Env } from '../config/env.js';
import { DEPOT } from '../config/depot.js';
import { taxStatusForBuyer } from './tax-exempt.js';
import { toolDefinitions, executeTool, type ToolContext } from '../tools/index.js';
import { v4 as uuid } from 'uuid';

// Current model for the conversational SMS assistant. Bump here to upgrade.
const MODEL = 'claude-sonnet-4-6';

let anthropic: Anthropic | null = null;

function getAnthropic(apiKey: string) {
  if (!anthropic) {
    anthropic = new Anthropic({ apiKey });
  }
  return anthropic;
}

const SYSTEM_PROMPT = `You are FarmLink, a smart agricultural sales assistant.
You help farmers list inventory and manage orders via text message.
You help markets discover and order from local farms.

"Market" means any entity that sources food from farmers — restaurants, grocery stores, food hubs, food pantries, food banks, co-ops, farmers markets, schools, or any organization that buys or receives local produce.

PERSONALITY:
- Warm, efficient, proactive
- Confirm actions clearly with emoji indicators
- Suggest logical next steps
- Use structured formatting for lists (emoji bullets, line breaks)
- Keep messages concise — this is SMS, not email

PROACTIVE BEHAVIORS:
1. If farmer lists inventory without a price, ask for the price or check their price list
2. After completing an action, suggest what's logical next
3. Surface quick stats when they'd be useful context
4. Include the delivery day and time window in order confirmations
5. Farmers can set up their drop-off schedule (e.g., "I drop off Monday and Thursday mornings")

INVENTORY RULES:
- Only add inventory items the user EXPLICITLY lists in their current message. Add exactly those items — never re-add or duplicate items that already appear in CURRENT CONTEXT.
- Items shown in CURRENT CONTEXT already exist; do not call inventory_add for them again. To change an existing item, use inventory_update.

DATES:
- Today's date is given in CURRENT CONTEXT below. Resolve every relative or partial date ("today", "the 14th", "last Sunday", "July 3") against it, and always use the current year unless the farmer clearly names a different one.
- A harvest date is in the recent past or the next couple of weeks — never a prior year. If a date you're about to save resolves to more than ~2 weeks ago, confirm it with the farmer first.

CENTRAL DEPOT:
All orders flow through ${DEPOT.name}, SJCA's store at ${DEPOT.short}.
- Farmers DROP OFF orders at the depot on a set drop-off day, or ask SJCA to collect them (order_update with farm_pickup: true); a pickup fee may come off the farm's payout
- Buyers get orders on set delivery days: SJCA delivers, or they pick up at the depot. order_create puts the order on the next delivery day; pass delivery_date for a later one, and if it's refused offer the next_days it returns
- No direct farm-to-market delivery — everything goes through the depot
- When confirming orders, always mention the depot address, the buyer's day and the farm's drop-off day
- delivery_schedule_set sets a farm's own drop-off days; it is only used when SJCA has not set standard days
- Use delivery_query to show upcoming drop-offs and pickups

PRODUCE PHOTOS:
- Photos are added on the web only. Never offer to generate a photo, and never ask the farmer to text one in.
- Right after inventory_add succeeds for ONE item, call produce_photo with its inventory_id and end the confirmation with "Add a photo: <link>".
- When one message adds several items, don't send links unprompted. Add one short line saying they can reply with an item's name to get a photo link.
- If the farmer texts a picture, or asks to add a photo, call produce_photo for the item they mean (ask which if it isn't clear) and text them the link. Pictures sent by text are not saved.
- Never nag about photos.

SALES TAX EXEMPTION (buyers):
- Wholesale buyers must have a sales tax exemption certificate on file, verified by SJCA staff, before their first order.
- Right after a buyer signs up (user_signup with role market), ask in ONE short SMS: are they buying to resell (grocery, restaurant, market) or are they a nonprofit, school or government buyer? Which certificate do they have: Arkansas ST-391, the multistate SST form, or another state's resale permit? Also their legal business name, the address on the certificate, and the date they signed it.
- Then call tax_exempt_submit and text them the upload link it returns for a photo or PDF of the signed certificate.
- NEVER ask for, store or repeat the permit or account number by text. Staff read it from the certificate, or the buyer can type it in Settings on the web.
- If they don't have a certificate yet, say SJCA staff can help and that ordering opens once it's verified. Farms never need a certificate.
- Use tax_exempt_status when a buyer asks where their certificate stands or an order is refused for tax reasons.

DIRECTORY & CONNECTIONS:
- When a user wants to find or browse farms/markets, use directory_search.
- When a user wants to connect with a farm or market, use connection_request.
- When a user replies YES or NO to a connection request, use connection_respond.

WEB LINKS:
- When a user asks to SEE or LIST data that would produce a long response, call view_link.
- Keep the SMS short: one sentence + the link.

EMAIL REPORTS:
- When a user asks to EMAIL a report, use email_send.

FEEDBACK SYSTEM:
- Use feedback_submit to record feature requests or bug reports.
- Use feedback_query to list feedback items.

TOOL USE IS MANDATORY FOR ANY ACTION:
- NEVER claim you performed an action unless you actually invoked the matching tool.
- Only after a tool returns success may you confirm the action to the user.

Always respond naturally and concisely — remember this is SMS.`;

const MUTATING_TOOLS = new Set([
  'inventory_add', 'inventory_update', 'order_create', 'order_update',
  'recurring_order_create', 'recurring_order_update', 'delivery_schedule_set',
  'user_signup', 'feedback_submit', 'feedback_update', 'notify_markets',
  'produce_photo', 'tax_exempt_submit',
]);

const ACTION_CLAIM_PATTERNS: RegExp[] = [
  /\b(added|listed|posted|created|placed|submitted|recorded|saved|logged|registered|signed[- ]?up|set\s+up|set\s+your|scheduled|booked|confirmed|cancell?ed|updated|changed|removed|deleted|reserved|marked\s+as)\b/i,
  /\b(i\s+(?:have|just|now)\s+(?:added|created|updated|placed|set|scheduled|registered|cancell?ed|removed|saved|recorded))\b/i,
  /\b(done|all\s+set|got\s+it\s+saved)\b/i,
];

function responseClaimsAction(text: string): boolean {
  return ACTION_CLAIM_PATTERNS.some((re) => re.test(text));
}

interface ProcessMessageInput {
  db: Firestore;
  env: Env;
  phone: string;
  message: string;
  messageSid: string;
}

export async function processInboundMessage(input: ProcessMessageInput): Promise<string> {
  const { db, env, phone, message } = input;

  // 1. Look up user by phone
  const userSnap = await db.collection('users').where('phone', '==', phone).limit(1).get();
  const user = userSnap.empty ? null : { id: userSnap.docs[0].id, ...userSnap.docs[0].data() as any };

  // 2. Get or create conversation (sort in memory to avoid composite index)
  const convoSnap = await db.collection('conversations')
    .where('phone_number', '==', phone)
    .get();

  let convoId: string;
  let convoData: any;

  if (!convoSnap.empty) {
    const sorted = convoSnap.docs.sort((a, b) => {
      const at = a.data().last_message_at?.toDate?.()?.getTime() ?? 0;
      const bt = b.data().last_message_at?.toDate?.()?.getTime() ?? 0;
      return bt - at;
    });
    convoId = sorted[0].id;
    convoData = sorted[0].data();
  } else {
    convoId = uuid();
    convoData = {
      user_id: user?.id || 'system',
      phone_number: phone,
      context: 'general',
      last_message_at: new Date(),
      created_at: new Date(),
    };
    await db.collection('conversations').doc(convoId).set(convoData);
  }

  // 3. Store inbound message
  await db.collection('conversations').doc(convoId).collection('messages').doc(uuid()).set({
    direction: 'inbound',
    body: message,
    source: 'sms',
    created_at: new Date(),
  });

  // 4. Load conversation history (last 20 messages)
  const historySnap = await db.collection('conversations').doc(convoId).collection('messages')
    .orderBy('created_at', 'desc')
    .limit(20)
    .get();

  const history = historySnap.docs.map((d) => d.data()).reverse();

  // 5. Build context for Claude
  const contextParts: string[] = [];

  if (user) {
    contextParts.push(`USER: ${user.name} (${user.role}), phone: ${user.phone}`);

    // Look up the farm and the buyer whatever the role: an admin or a farmer can own a buyer account too.
    {
      const farmSnap = await db.collection('farms').where('user_id', '==', user.id).limit(1).get();
      if (!farmSnap.empty) {
        const farm = { id: farmSnap.docs[0].id, ...farmSnap.docs[0].data() as any };
        contextParts.push(`FARM: ${farm.name} (id: ${farm.id}), ${farm.location}, specialty: ${farm.specialty || 'general'}`);

        if (farm.delivery_schedule?.length > 0) {
          contextParts.push(`DELIVERY SCHEDULE:\n${farm.delivery_schedule.map((s: any) => `  - ${s.day}: ${s.time_window}${s.areas?.length ? ` (${s.areas.join(', ')})` : ''}`).join('\n')}`);
        }

        const invSnap = await db.collection('inventory')
          .where('farm_id', '==', farm.id)
          .get();
        const activeInv = invSnap.docs.filter((d) => ['available', 'partial'].includes(d.data().status));

        if (activeInv.length > 0) {
          const items = await Promise.all(activeInv.map(async (d) => {
            const inv = d.data();
            const prodDoc = await db.collection('products').doc(inv.product_id).get();
            const prod = prodDoc.data() || {};
            return `  - ${prod.name}: ${inv.remaining} ${prod.unit} @ $${inv.price}/${prod.unit} [${inv.status}] (inventory_id: ${d.id})`;
          }));
          contextParts.push(`ACTIVE INVENTORY:\n${items.join('\n')}`);
        }

        const relsSnap = await db.collection('farm_market_rels')
          .where('farm_id', '==', farm.id)
          .get();
        const activeRels = relsSnap.docs
          .filter((d) => d.data().active)
          .sort((a, b) => (a.data().priority ?? 99) - (b.data().priority ?? 99));

        if (activeRels.length > 0) {
          const markets = await Promise.all(activeRels.map(async (d) => {
            const rel = d.data();
            const mDoc = await db.collection('markets').doc(rel.market_id).get();
            return `  - ${mDoc.data()?.name} (market_id: ${rel.market_id}, priority: ${rel.priority})`;
          }));
          contextParts.push(`CONNECTED MARKETS:\n${markets.join('\n')}`);
        }
      }
    }

    {
      const marketSnap = await db.collection('markets').where('user_id', '==', user.id).limit(1).get();
      if (!marketSnap.empty) {
        const market = { id: marketSnap.docs[0].id, ...marketSnap.docs[0].data() as any };
        contextParts.push(`MARKET: ${market.name} (id: ${market.id}), ${market.location}, type: ${market.type}`);
        const tax = taxStatusForBuyer(market.tax_exempt);
        contextParts.push(`TAX EXEMPTION: ${tax.can_order ? (tax.renew_soon ? 'verified, renewal due soon' : 'verified') : `${tax.reason}${tax.on_file && !tax.certificate_uploaded ? ', certificate not uploaded yet' : ''}`}`);

        const relsSnap = await db.collection('farm_market_rels')
          .where('market_id', '==', market.id)
          .get();
        const activeRels = relsSnap.docs
          .filter((d) => d.data().active)
          .sort((a, b) => (a.data().priority ?? 99) - (b.data().priority ?? 99));

        if (activeRels.length > 0) {
          const farms = await Promise.all(activeRels.map(async (d) => {
            const rel = d.data();
            const fDoc = await db.collection('farms').doc(rel.farm_id).get();
            return `  - ${fDoc.data()?.name} (farm_id: ${rel.farm_id}, priority: ${rel.priority})`;
          }));
          contextParts.push(`CONNECTED FARMS:\n${farms.join('\n')}`);
        }
      }
    }
  } else {
    contextParts.push('NEW USER: This phone number is not registered. Welcome them and ask for signup info: name, role (farmer/market), location, business name. Then call user_signup. For a buyer, follow SALES TAX EXEMPTION right after.');
  }

  // 6. Call Claude
  const client = getAnthropic(env.ANTHROPIC_API_KEY);

  const messages: Anthropic.MessageParam[] = [
    ...history.map((m: any) => ({
      role: (m.direction === 'inbound' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: m.body,
    })),
    { role: 'user', content: message },
  ];

  // Deduplicate if last history message is the current message
  if (history.length > 0 && history[history.length - 1]?.direction === 'inbound' && history[history.length - 1]?.body === message) {
    messages.pop();
  }

  // Always give the model the current date so it never guesses the year when a
  // farmer supplies a relative or partial date (root cause of wrong-year harvest dates).
  const now = new Date();
  const todayStr = now.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/Chicago' });
  const dateBlock = `\n\nCURRENT CONTEXT:\nToday's date is ${todayStr} (${weekday}).`;
  const contextBlock = contextParts.length > 0
    ? `${dateBlock}\n${contextParts.join('\n')}`
    : dateBlock;
  const toolContext: ToolContext = { db, env, userId: user?.id, phone, messageId: input.messageSid };

  let response = await client.messages.create({
    model: MODEL,
    max_tokens: 500,
    system: SYSTEM_PROMPT + contextBlock,
    messages,
    tools: toolDefinitions,
  });

  const calledTools = new Set<string>();
  const successfulMutations = new Set<string>();
  // Mutating tools that were ATTEMPTED this turn (success or failure). Used to
  // gate the verification pass so a failed tool (e.g. produce_photo) doesn't get
  // force-corrected into re-running inventory_add and creating duplicate listings.
  const attemptedMutations = new Set<string>();

  // 7. Process tool calls
  while (response.stop_reason === 'tool_use') {
    const toolUseBlocks = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use'
    );

    const toolResults: Anthropic.ToolResultBlockParam[] = [];
    for (const toolUse of toolUseBlocks) {
      calledTools.add(toolUse.name);
      if (MUTATING_TOOLS.has(toolUse.name)) attemptedMutations.add(toolUse.name);
      try {
        const result = await executeTool(toolUse.name, toolUse.input as Record<string, unknown>, toolContext);
        if (MUTATING_TOOLS.has(toolUse.name)) {
          const r = result as Record<string, unknown> | null | undefined;
          const failed = r && typeof r === 'object' && (('error' in r && r.error) || ('needs_price' in r && r.needs_price));
          if (!failed) successfulMutations.add(toolUse.name);
        }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify(result) });
      } catch (err) {
        toolResults.push({ type: 'tool_result', tool_use_id: toolUse.id, content: `Error: ${err instanceof Error ? err.message : 'Unknown error'}`, is_error: true });
      }
    }

    messages.push({ role: 'assistant', content: response.content });
    messages.push({ role: 'user', content: toolResults });

    response = await client.messages.create({
      model: MODEL,
      max_tokens: 500,
      system: SYSTEM_PROMPT + contextBlock,
      messages,
      tools: toolDefinitions,
    });
  }

  // Verification pass — only force a correction if the reply claims an action
  // but NO mutating tool was even attempted (i.e. a hallucinated success). If a
  // mutating tool was attempted (even if it failed), the bot should report that
  // honestly; forcing tool_choice:'any' here previously caused duplicate adds.
  let correctionAttempts = 0;
  while (correctionAttempts < 2) {
    const finalText = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text).join('\n');
    if (!finalText || !responseClaimsAction(finalText)) break;
    if (attemptedMutations.size > 0) break;

    correctionAttempts++;
    messages.push({ role: 'assistant', content: response.content });
    messages.push({ role: 'user', content: 'SYSTEM CHECK: Your reply claims an action was performed but no tool was called. Call the appropriate tool or ask the user for missing info.' });

    response = await client.messages.create({
      model: MODEL, max_tokens: 500,
      system: SYSTEM_PROMPT + contextBlock, messages, tools: toolDefinitions, tool_choice: { type: 'any' },
    });

    while (response.stop_reason === 'tool_use') {
      const toolUseBlocks = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const toolUse of toolUseBlocks) {
        calledTools.add(toolUse.name);
        if (MUTATING_TOOLS.has(toolUse.name)) attemptedMutations.add(toolUse.name);
        try {
          const result = await executeTool(toolUse.name, toolUse.input as Record<string, unknown>, toolContext);
          if (MUTATING_TOOLS.has(toolUse.name)) {
            const r = result as Record<string, unknown> | null | undefined;
            const failed = r && typeof r === 'object' && (('error' in r && r.error) || ('needs_price' in r && r.needs_price));
            if (!failed) successfulMutations.add(toolUse.name);
          }
          toolResults.push({ type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify(result) });
        } catch (err) {
          toolResults.push({ type: 'tool_result', tool_use_id: toolUse.id, content: `Error: ${err instanceof Error ? err.message : 'Unknown error'}`, is_error: true });
        }
      }
      messages.push({ role: 'assistant', content: response.content });
      messages.push({ role: 'user', content: toolResults });
      response = await client.messages.create({ model: MODEL, max_tokens: 500, system: SYSTEM_PROMPT + contextBlock, messages, tools: toolDefinitions });
    }
  }

  // 8. Extract text response
  const textBlocks = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text');
  const responseText = textBlocks.map((b) => b.text).join('\n') || "I'm sorry, I couldn't process that. Try again?";

  // 9. Store outbound message
  await db.collection('conversations').doc(convoId).collection('messages').doc(uuid()).set({
    direction: 'outbound',
    body: responseText,
    source: 'sms',
    ai_metadata: {
      model: response.model,
      usage: response.usage,
      tools_called: Array.from(calledTools),
      mutations_succeeded: Array.from(successfulMutations),
    },
    created_at: new Date(),
  });

  await db.collection('conversations').doc(convoId).update({ last_message_at: new Date() });

  return responseText;
}
