// Prompt jumps (alt+p/alt+n) stop where a block's first line opens an OSC 133 zone. pi zones my
// messages and its text replies; this moves the stops to what I typed: messages, /skill: and !.
import { AssistantMessageComponent, BashExecutionComponent, SkillInvocationMessageComponent } from '@earendil-works/pi-coding-agent'

// The zone start pi's jumps look for; fullscreen strips it before output.
const MARK = '\x1b]133;A\x07'

export default function () {
  // Replies drawn by their parent class skip the zone.
  const reply = AssistantMessageComponent.prototype
  reply.render = Object.getPrototypeOf(reply).render
  // A skill with text after it already stops at that text, which pi draws as my message.
  mark(SkillInvocationMessageComponent, block => !block.skillBlock?.userMessage)
  mark(BashExecutionComponent)
}

type Block = { skillBlock?: { userMessage?: string } }

function mark(component: { prototype: object }, when: (block: Block) => boolean = () => true) {
  const proto = component.prototype as { render(width: number): string[] }
  // Already marked by this extension before a /reload.
  if (Object.hasOwn(proto, 'render')) return
  const render = Object.getPrototypeOf(proto).render
  proto.render = function (this: Block, width: number) {
    const lines: string[] = render.call(this, width)
    return lines.length && when(this) ? [MARK + lines[0], ...lines.slice(1)] : lines
  }
}
