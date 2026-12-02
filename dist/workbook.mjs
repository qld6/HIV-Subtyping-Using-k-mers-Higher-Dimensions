const escapeXml = value => String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\r", "&#13;");
const encoder = new TextEncoder();
const xml = '<?xml version="1.0" encoding="UTF-8"?>';
const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageNs = "http://schemas.openxmlformats.org/package/2006/relationships";
const crcTable = Uint32Array.from({length: 256}, (_, i) => {
    for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
    return i;
});

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const value of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ value) & 255];
    return (crc ^ 0xffffffff) >>> 0;
}

function storedZip(files) {
    const chunks = [], directory = [];
    let offset = 0, directorySize = 0;
    for (const [path, contents] of files) {
        const name = encoder.encode(path), data = encoder.encode(contents), crc = crc32(data);
        const local = new DataView(new ArrayBuffer(30));
        const central = new DataView(new ArrayBuffer(46));
        local.setUint32(0, 0x04034b50, true);
        local.setUint16(4, 20, true);
        local.setUint32(14, crc, true);
        local.setUint32(18, data.length, true);
        local.setUint32(22, data.length, true);
        local.setUint16(26, name.length, true);
        central.setUint32(0, 0x02014b50, true);
        central.setUint16(4, 20, true);
        central.setUint16(6, 20, true);
        central.setUint32(16, crc, true);
        central.setUint32(20, data.length, true);
        central.setUint32(24, data.length, true);
        central.setUint16(28, name.length, true);
        central.setUint32(42, offset, true);
        chunks.push(local.buffer, name, data);
        directory.push(central.buffer, name);
        offset += 30 + name.length + data.length;
        directorySize += 46 + name.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, directorySize, true);
    end.setUint32(16, offset, true);
    return new Blob([...chunks, ...directory, end.buffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });
}

export function workbook(rows) {
    if (rows.length > 1048576 || rows[0].length > 16384) throw new Error("The report exceeds Excel worksheet limits.");
    const sheet = rows.map((row, index) => '<row r="' + (index + 1) + '">' + row.map(value =>
        typeof value === "number" ? '<c><v>' + value + '</v></c>' :
        '<c t="inlineStr"><is><t xml:space="preserve">' + escapeXml(value) + '</t></is></c>'
    ).join("") + "</row>").join("");
    return storedZip([
        ["[Content_Types].xml", xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
        ["_rels/.rels", xml + '<Relationships xmlns="' + packageNs + '"><Relationship Id="rId1" Type="' + relationNs + '/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
        ["xl/workbook.xml", xml + '<workbook xmlns="' + sheetNs + '" xmlns:r="' + relationNs + '"><sheets><sheet name="Evaluation" sheetId="1" r:id="rId1"/></sheets></workbook>'],
        ["xl/_rels/workbook.xml.rels", xml + '<Relationships xmlns="' + packageNs + '"><Relationship Id="rId1" Type="' + relationNs + '/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
        ["xl/worksheets/sheet1.xml", xml + '<worksheet xmlns="' + sheetNs + '"><sheetData>' + sheet + '</sheetData></worksheet>']
    ]);
}
