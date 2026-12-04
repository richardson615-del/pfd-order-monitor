# PFD Order Box firmware 1.1.3 (Waveshare ESP32-S3-Touch-LCD-7 + Eatabit EP-300 printer)

**Status:** 1.1.2 builds, and every screen and its logic are tested on a computer (below). It has not run on a real board yet. On first boot, check the picture timing, the touch direction and the buzzer pin.

## What the box does
- **New order:** the ticket prints and the edge of the screen glows. The box beeps until someone taps **GOT IT**, which accepts the order at the restaurant's prep time (busy time included). Uber Eats orders show **ACCEPT** / **Deny** instead. Deny asks for a reason (too busy, item out, closing, other), then the CRM refuses the order with Uber.
- **Missed order:** after 2 minutes with no tap, the screen goes red and the box beeps every 2 seconds. Dispatch gets the "order not acknowledged" alert.
- **Home:** open orders, oldest first. Each one shows:
  - its ready timer (amber under 5 minutes, red when late)
  - the driver and their ETA ("Mike, 6 min away", "Mike is here")
  - an Uber Eats stripe
- **Order:**
  - READY
  - +5 / +10 min
  - change the ready time
  - reprint
  - tell dispatch: "Missing item", "Pickup here", "Driver?"
- **Toolbar:**
  - **Busy:** add 10/15/20/30 min for 30 min, 1 hour or 2 hours.
  - **Pause:** stop online orders for 15/30/60/120 minutes or the rest of today.
  - **Msgs:** dispatch's replies, plus quick messages.
  - **86:** sold out for today, or back on.
  - **Today:** orders, food sales, average order and most-ordered item.
- **Idle screen:** shows after 3 minutes with nothing open: a big clock, today's orders and the restaurant's promo line (set in the CRM).
- **Printer paper:** the box reads the EP-300 paper sensor every minute. Low paper or out of paper shows on the screen, in the CRM and on the tablet.
- **Remote tools (CRM Equipment, the device page):** reboot, screenshot (shown on that page) and reprint an order by number.
- **Backup internet:** enter a hotspot or LTE router on the settings page. If the store WiFi is down for a minute, the box switches to the backup, and switches back when the store WiFi returns.

## Flashing (first time, USB)
- Flash `pfd-orderbox-1.1.3-full.bin` at **0x0**. Hold BOOT, tap RESET, release BOOT, then Connect in the web flasher.
- After that, it updates itself (Product=orderbox on /api/print/firmware). Releases go in pfd-order-monitor `public/firmware/orderbox/` and `lib/printers/orderbox-firmware-plan.json`.

## Wiring
- **Printer TTL:** the board's UART terminal. GPIO43 = TX to the printer's RX, GPIO44 = RX from the printer's TX, plus GND. 19200 baud. The RX wire is what makes the paper sensor work.
- **Buzzer:** an active 5V buzzer on GPIO6 (Sensor AD header) and GND. The pin can be changed on the settings page.
- **Power:** a 12V supply to the printer, and a 12V-to-5V USB-C step-down into the board.
- No free GPIO is left for a cellular modem (the RS485 and CAN pins go through transceivers). That's why backup internet is a second WiFi (an LTE hotspot) and not a modem.

## Things to check on first boot
1. **Picture:** if it rolls, shifts or flickers, adjust the PANEL_* timing in `src/board.h`.
2. **Touch:** tap a button. If taps land in the wrong place, flip the mapping in `mapTouch()`.
3. **Orientation:** settings page, Screen orientation.
4. **Buzzer:** settings page, Printer wiring (pin).
5. **Screenshot:** take one from the CRM device page and check it is the right way up.

## Tests (run on a computer)
- `g++ -std=c++17 test/host_test.cpp && ./a.out` runs the logic: 58 checks. It covers parsing the server reply (order items and totals, Stats, menu prices), the price keypad, timers, driver lines, the menu, screenshot encoding and rotation, backup WiFi switching, and paper status.
- `tools/render_screens.sh out/` compiles the real `ui.h` against a pixel canvas. It draws every screen (`screens/`) and taps through the flows: 48 checks. Those checks cover which server call each button makes, that no buttons overlap and that every button is on screen.
- `test/e2e_test.cpp` parses replies produced by the bridge's real handlers (`test/fixtures/`): 15 checks.
- Bridge side: pfd-order-monitor `scripts/test-orderbox.ts` (24 checks).

## 1.2.0 (2026-12-04): the new look, Stats, Menu edits
Matt 2026-12-03: "can we change the look i want this to look more modern, futuristic, expensive", then "looks good can you add a stats screen? could they see there menu? do simple updates on items change price block item?"
- Every screen is drawn into a 480x800 buffer in PSRAM (`src/surface.h`) and shown in one blit: no half-drawn frames, smooth (antialiased) text, rounded corners, glows, dithered gradients. The design is the canvas "PFD Order Box: new look".
- Fonts: Space Grotesk and Inter (OFL) as 4-bit smooth fonts, made by `tools/aafont.py` into `src/aafonts.h` (about 280 KB). The dock and button icons are drawn the same way.
- Home: today at a glance (open, today, sales), order cards with timer chips and the driver, a dock (Busy, Pause, Dispatch, Menu, Stats).
- New order: the items and total (bridge 1.2 `oi=` lines), and a ready time to pick before GOT IT.
- Order: progress (received, accepted, cooking, picked up), the driver card, items, +5 / +10 / Reprint, Tell dispatch, FOOD READY.
- Stats: Today or 7 days, sales against last week, orders, average, ready time, on time, orders by hour or day, top 3. A bridge without `Stats` falls back to today's numbers from the Sync.
- Menu by category with prices; an item: Available / Sold out today / Hide and a price keypad. Changes go through the tablet's menu-change path, so PFD checks them before they're live.
- The New order frame breathes mint, red once it's late, drawn straight to the panel.

## 1.1.3 (2026-12-03): fixes from the first real board

- **Boot loop:** the ROM could not load a QIO bootloader on this module (`ets_loader.c 78`, endless watchdog resets). Flash mode is now DIO.
- **Picture slipping / ghosting:** 10-line bounce buffer, Waveshare's vertical porches (16/4/16), 14 MHz pixel clock, and the screen is only redrawn when a Sync changes something on it (`displaySig`).
- **Crash after the first Sync:** the loop task's 8 KB stack overflowed; it is now 32 KB.
- **Long order numbers** shrink or cut to one line (`bigNumber`).
- **Printer header:** the printer wires go on the UART2 header (TXD to printer RX, GND), slide switch on UART2. Logs go to the USB port, so the printer never gets log text. The chip's ROM still prints a few lines at power-up on GPIO43, which the printer prints as junk after a restart; moving the printer to another pin is planned.
- Flash the full image only on a blank board: it overwrites the settings area (WiFi, device key). Updates use the update image, which keeps settings.
- Build needs `lib/GFX_Library_for_Arduino` (moononournation/Arduino_GFX v1.5.6), now in the source zip.
