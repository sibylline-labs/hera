// Runs argv[2..] under Bun on a pseudo-terminal of its own, copies what it prints to stdout, and ends
// at the line `PTY-END`. Once the output holds `READY <pid>`, performs PTY_ACTION: `ctrl-c` types it,
// `type` types a line, a signal name goes to <pid>.
const action = process.env.PTY_ACTION
const decoder = new TextDecoder()
let output = ""
let acted = false

Bun.spawn(process.argv.slice(2), {
  terminal: {
    cols: 80,
    rows: 24,
    data(terminal, chunk) {
      const text = decoder.decode(chunk, { stream: true })
      output += text
      process.stdout.write(text)
      if (output.includes("PTY-END")) process.exit(0)
      // The pid is whole once something follows it: a read can end inside its digits.
      const ready = /READY (\d+)\s/.exec(output)
      if (!ready || acted || !action) return
      acted = true
      if (action === "ctrl-c") terminal.write("\x03")
      else if (action === "type") terminal.write("typed\n")
      else process.kill(Number(ready[1]), action)
    }
  }
})
