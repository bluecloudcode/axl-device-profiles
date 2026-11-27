# AXL device-profile catalog

A catalog of Modbus RTU **device profiles** for the `AXL device` node of
[node-red-contrib-axl-bk-eth](https://github.com/bluecloudcode/phoenix_remote_io). A
profile describes a device as a list of registers, the way its data sheet lists them;
the node works out the Modbus requests itself. Nothing device-specific is bundled in the
npm package: users install profiles from a catalog like this one into their own store
(`<Node-RED user dir>/axl-device-profiles`).

## Using it

In the Node-RED editor: **AXL** sidebar → *Device profiles* → **Fetch** (this catalog is
the default) → **install** the profiles you need. They then appear in the AXL device
node's profile list, with the device's serial settings filled in.

## Layout

```
profiles/<id>.json    one device profile per file, named after its id
index.json            the list the sidebar reads - built from the profiles, not by hand
editor/               the profile editor as a page (index.html) and the rules it uses
validate.js           the catalog's check (the same rules file as the runtime)
```

## A profile

```json
{
  "format": 2,
  "id": "XY-MD02",
  "name": "XY-MD02 temp / hum",
  "device": { "unitId": 1, "baud": 9600, "databits": 8, "parity": "none", "stopbits": 1 },
  "registers": [
    { "name": "tempc", "label": "Temp", "table": "input", "address": 1, "type": "int16", "scale": 0.1, "unit": "°C" },
    { "name": "hump", "label": "Hum", "table": "input", "address": 2, "type": "uint16", "scale": 0.1, "unit": "%" }
  ]
}
```

- `table`: `coil`, `discrete`, `input` or `holding`; `address`: as sent on the wire,
  0-based (data sheet `40001` = holding `0`).
- `type`: `bool`, `int16`, `uint16`, `int32`, `uint32`, `int64`, `uint64`, `float32`,
  `float64`, `bcd16`, `bcd32`, `string`, `bit`, `bits`, `flags`, `enum`, `hex`; with
  `scale`, `offset`, `unit`, byte/word `order`, `invalid` codes.
- `access`: `r` (default), `rw` (a settable value, with `min` / `max` / `allowed`), or `w`
  with a fixed `value` (a command such as start / stop).
- `device`: the serial settings and factory unit id from the data sheet, and limits
  (`maxRegisters`, `maxGap`, `writeFunction`).

The full description is in the package README; the schema is
`schema/device-profile.schema.json` there.

## The editor

**https://bluecloudcode.github.io/axl-device-profiles/editor/**

`editor/index.html` is the same profile editor as in Node-RED, as a page that needs no
server: open it at the address above (GitHub Pages), or download the `editor` folder and
open the file. It lists this catalog, keeps drafts in the browser, reads a
register table pasted from a data sheet, checks the decoding with raw values, and
downloads the profile. It has no "Try on device": that needs Node-RED.

## Contributing a profile

1. Make the profile in the editor (in Node-RED, where you can try it on the device, or on
   the page).
2. On the page press **Submit to catalog…**: GitHub's own editor opens with the file
   filled in. Commit it, or - without write access - let GitHub make a pull request. (By
   hand: add `profiles/<id>.json`.)
3. The check runs on the pull request. After the merge `index.json` is rebuilt by itself.

Say in the profile's `source` where the registers come from (manual and table), and
whether it was tried on a device.

## Hosting your own

Copy this repository, and point the sidebar at the raw URL of your `index.json`. Change
`CATALOG` at the top of the script in `editor/index.html` to your repository, so the page
lists and submits to yours.

## Checks

```bash
node validate.js                 # every profile valid, and named after its id
node validate.js --write-index   # also rebuild index.json
```

The files in `editor/` are copies from the package (`tools/sync-catalog-editor.sh`
there); don't edit them here.
