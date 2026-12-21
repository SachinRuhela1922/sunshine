// Date Sheet PDF: har class ka EK page, us page par us class ke saare exams
// (Unit 1, Unit 2, Half Yearly, Unit 3, Unit 4, Annual) ki date sheet.
const PDFDocument = require("pdfkit");

const EXAMS = ["Unit 1", "Unit 2", "Half Yearly", "Unit 3", "Unit 4", "Annual"];

const RED = "#b41e1e";
const DARK = "#141414";
const MUTED = "#6e6e78";
const LINE = "#8a8a8a";
const HOLIDAY_BG = "#fdecea";

function formatDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
    return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || "");
}

function time12h(time) {
    if (!/^\d{2}:\d{2}$/.test(time || "")) return "";
    let [h, m] = time.split(":").map(Number);
    const ampm = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${h}:${String(m).padStart(2, "0")} ${ampm}`;
}

const isHoliday = s => /holiday/i.test(String(s || ""));

function classTitle(name) {
    return /^\d+(st|nd|rd|th)?$/i.test(name) ? `Class ${name}` : name;
}

// April se naya session
function sessionLabel(now) {
    const ist = new Date(now.getTime() + 330 * 60 * 1000);
    const y = ist.getUTCFullYear();
    const start = ist.getUTCMonth() >= 3 ? y : y - 1;
    return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

// Ek line me text; jagah kam ho to font chhota karo (kata hua text na dikhe)
function fitText(doc, text, x, y, width, font, size, color, align = "left") {
    doc.font(font);
    let s = size;
    while (s > 4.5 && doc.fontSize(s).widthOfString(text) > width) s -= 0.25;
    doc.fontSize(s).fillColor(color)
        .text(text, x, y + (size - s) / 2, { width, align, lineBreak: false, ellipsis: true, height: s + 2 });
}

// Ek exam ka box: title + table
function drawExam(doc, card, x, y, w, maxH) {
    const rows = [...(card.subjects || [])].sort((a, b) =>
        String(a.date || "").localeCompare(String(b.date || "")));

    const titleH = 18;
    const headH = 15;
    const rowH = Math.min(19, (maxH - titleH - headH) / Math.max(rows.length, 1));
    const font = Math.max(5.5, Math.min(8.5, rowH - 4));
    const hasTime = rows.some(r => r.startTime && r.endTime);

    const cols = hasTime
        ? [["Date", 0.19], ["Day", 0.14], ["Subject", 0.34], ["Time", 0.33]]
        : [["Date", 0.23], ["Day", 0.23], ["Subject", 0.54]];
    let cx = x;
    const c = cols.map(([h, f]) => {
        const col = { h, x: cx, w: w * f };
        cx += col.w;
        return col;
    });

    doc.rect(x, y, w, titleH).fill(RED);
    fitText(doc, card.exam.toUpperCase() + (card.roomNo ? `  -  ROOM ${String(card.roomNo).toUpperCase()}` : ""), x + 4, y + 5, w - 8, "Helvetica-Bold", 10, "#ffffff", "center");

    let cy = y + titleH;
    doc.rect(x, cy, w, headH).fill("#f3e3e3");
    c.forEach(col => fitText(doc, col.h, col.x + 3, cy + 4, col.w - 6, "Helvetica-Bold", 8, DARK));
    cy += headH;

    const vline = (lx, from, to) => doc.moveTo(lx, from).lineTo(lx, to).lineWidth(0.5).strokeColor(LINE).stroke();
    const hline = ly => doc.moveTo(x, ly).lineTo(x + w, ly).lineWidth(0.5).strokeColor(LINE).stroke();

    hline(cy);
    c.slice(1).forEach(col => vline(col.x, y + titleH, cy));

    rows.forEach(r => {
        const ty = cy + (rowH - font) / 2;
        const holiday = isHoliday(r.subject);
        if (holiday) doc.rect(c[2].x, cy, x + w - c[2].x, rowH).fill(HOLIDAY_BG);

        fitText(doc, formatDate(r.date), c[0].x + 3, ty, c[0].w - 5, "Helvetica-Bold", font, DARK);
        fitText(doc, String(r.day || "").slice(0, 3).toUpperCase(), c[1].x + 3, ty, c[1].w - 5, "Helvetica-Bold", font, DARK);

        if (holiday) {
            fitText(doc, String(r.subject).toUpperCase(), c[2].x + 3, ty, x + w - c[2].x - 6, "Helvetica-Bold", font, RED, "center");
        } else {
            fitText(doc, String(r.subject || ""), c[2].x + 3, ty, c[2].w - 5, "Helvetica-Bold", font, DARK);
            if (hasTime) {
                const t = r.startTime && r.endTime ? `${time12h(r.startTime)} - ${time12h(r.endTime)}` : "-";
                fitText(doc, t, c[3].x + 3, ty, c[3].w - 5, "Helvetica-Bold", font, DARK);
            }
        }

        c.slice(1).forEach(col => {
            if (holiday && col.h === "Time") return;
            vline(col.x, cy, cy + rowH);
        });
        cy += rowH;
        hline(cy);
    });

    doc.rect(x, y, w, cy - y).lineWidth(0.9).strokeColor(DARK).stroke();
}

/**
 * @param {NodeJS.WritableStream} out
 * @param {{ className: string, cards: object[] }[]} classes  page order me
 */
function writeDateSheetPdf(out, classes, now = new Date()) {
    const margin = 24;
    const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false });
    doc.pipe(out);

    classes.forEach(({ className, cards }) => {
        doc.addPage();
        const W = doc.page.width;
        const H = doc.page.height;
        const full = W - margin * 2;

        fitText(doc, "SUN SHINE JUNIOR HIGH SCHOOL", margin, 22, full, "Helvetica-Bold", 21, RED, "center");
        fitText(doc, "Mohalla Garhi Nai Abadi, Partapur Road, Pilkhuwa, Hapur (U.P.) - 245304", margin, 47, full, "Helvetica-Bold", 8.5, DARK, "center");
        fitText(doc, `DATE SHEET  -  ${classTitle(className).toUpperCase()}  -  SESSION ${sessionLabel(now)}`, margin, 62, full, "Helvetica-Bold", 13, DARK, "center");
        doc.moveTo(margin, 82).lineTo(W - margin, 82).lineWidth(1).strokeColor(RED).stroke();

        const ordered = EXAMS.map(e => cards.find(c => c.exam === e)).filter(Boolean);
        const missing = EXAMS.filter(e => !cards.some(c => c.exam === e));

        // 1-2 exams: poori chaudai, warna 2 column
        const nCols = ordered.length <= 2 ? 1 : 2;
        const nRows = Math.ceil(ordered.length / nCols);
        const gap = 10;
        const top = 92;
        const bottom = H - 62;
        const boxW = (full - gap * (nCols - 1)) / nCols;
        const boxH = (bottom - top - gap * (nRows - 1)) / nRows;

        ordered.forEach((card, i) => {
            const x = margin + (i % nCols) * (boxW + gap);
            const y = top + Math.floor(i / nCols) * (boxH + gap);
            drawExam(doc, card, x, y, boxW, boxH);
        });

        if (missing.length) {
            fitText(doc, `Date sheet not created yet: ${missing.join(", ")}`, margin, H - 56, full, "Helvetica-BoldOblique", 7.5, MUTED, "center");
        }

        const sigY = H - 28;
        doc.lineWidth(0.6).strokeColor(DARK);
        doc.moveTo(margin, sigY).lineTo(margin + 140, sigY).stroke();
        doc.moveTo(W - margin - 140, sigY).lineTo(W - margin, sigY).stroke();
        fitText(doc, "Class Teacher Signature", margin, sigY + 5, 140, "Helvetica-Bold", 8, DARK, "center");
        fitText(doc, "Principal Signature", W - margin - 140, sigY + 5, 140, "Helvetica-Bold", 8, DARK, "center");
    });

    doc.end();
}

module.exports = { writeDateSheetPdf, EXAMS };
