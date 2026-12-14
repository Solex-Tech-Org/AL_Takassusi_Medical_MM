sap.ui.define([], function () {
    "use strict";
    const CLASS = { Normal: "Normal", NuclearLiquid: "NM Liquid", NuclearPowder: "NM Powder", NursingShared: "Nursing" };
    const STATE = {
        Ready: "Success", Posted: "Information", Success: "Success", Blocked: "Error", NeedsCorrection: "Error", Error: "Error", BusinessError: "Error", TechnicalError: "Error",
        PostingBlocked: "Warning", WastePending: "Warning", NoWaste: "Success", Incomplete: "Warning",
        Reversed: "Warning", Pending: "Warning", Received: "Information", Open: "Warning", Completed: "Success",
        Draft: "Warning", Posting: "Information", PartiallyPosted: "Warning", Simulated: "Warning",
        Cancelled: "Error", "Partially Cancelled": "Warning",
        "Cancellation Failed": "Error", "Cancellation Uncertain": "Error", "Cancellation Processing": "Information",
        "Cancellation Review Required": "Error"
    };
    const postingHistoryEntries = value => {
        if (Array.isArray(value)) return value;
        if (typeof value !== "string" || !value.trim()) return [];
        const source = value.trim();
        const candidates = [source];
        const firstArray = source.indexOf("[");
        const lastArray = source.lastIndexOf("]");
        if (firstArray >= 0 && lastArray > firstArray) candidates.push(source.slice(firstArray, lastArray + 1));
        for (const candidate of candidates) {
            try {
                const parsed = JSON.parse(candidate);
                if (Array.isArray(parsed)) return parsed;
            } catch (error) { /* Ignore malformed payloads and use the legacy summary fallback. */ }
        }
        return [];
    };
    return {
        scanType: (code, descriptions) => {
            const value = String(code || "").trim();
            if (!value) return "—";
            const description = descriptions && Object.hasOwn(descriptions, value) ? descriptions[value] : "";
            return description ? `${value} – ${description}` : value;
        },
        canRetryCaseWaste: (status, materialClass, wasteStatus, document, year) => status === "Posted"
            && ["NuclearLiquid", "NuclearPowder"].includes(materialClass)
            && !!String(document || "").trim() && !!String(year || "").trim()
            // executeDailyClose creates the next version when the previous
            // close was safely reversed, so already-posted primary cases can
            // recover their waste without reposting the consumption.
            && ["WastePending", "Error", "Incomplete", "Reversed", "NoWaste"].includes(wasteStatus),
        canToggleCasePosting: (status, message) => status === "PostingBlocked" ||
            (["Received", "Ready", "Blocked", "NeedsCorrection", "Error"].includes(status)
                && !/(?:SAP posting result (?:could not be confirmed|is uncertain)|uncertain POST|Do not retry until .*SAP|verify .*SAP before retrying)/i.test(message || "")),
        classText: c => CLASS[c] || c || "",
        qtyUnit: (q, u) => (q == null ? "" : `${Number(q)} ${u || ""}`.trim()),
        num3: v => (v == null ? "" : Number(v).toFixed(3)),
        waste: (cls, v) => (v == null ? (cls === "NuclearLiquid" ? "At close" : "") : `${Number(v).toFixed(3)} Vial`),
        dateTime: v => {
            if (!v) { return ""; }
            const d = new Date(v);
            return isNaN(d.getTime()) ? String(v) : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
        },
        codeDescription: (code, options) => {
            const item = Array.isArray(options) && options.find(option => String(option.key) === String(code));
            return item ? item.text : (code || "-");
        },
        hospMod: (h, m, hospitals, modalities) => {
            const label = (code, options) => {
                const item = Array.isArray(options) && options.find(option => String(option.key) === String(code));
                return item ? item.text : (code || "-");
            };
            return `${label(h, hospitals)} / ${label(m, modalities)}`;
        },
        plantSloc: (p, s) => `${p || "-"} / ${s || "-"}`,
        dailyClose: (id, version, status) => [id ? `DC ${String(id).slice(0, 8)}…` : "", version ? `v${version}` : "", status || ""].filter(Boolean).join(" · "),
        sharePercent: value => (value == null || value === "" ? "" : `${(Number(value) * 100).toFixed(1)}%`),
        sharedItemCount: (posted, total) => `${Number(posted || 0)} of ${Number(total || 0)}`,
        sharedDocument: (document, year, item) => document ? `${document}/${year || ""}${item ? `/${item}` : ""}` : "",
        sharedTransactionStatusState: status => status === "PartiallyPosted" ? "Warning" : (STATE[status] || "None"),
        sharedQuantity: value => {
            if (value === null || value === undefined || value === "") return "";
            const text = String(value).trim();
            if (!/^-?\d+(?:\.\d+)?$/.test(text)) return text;
            return text.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
        },
        sharedStatusText: status => status === "PartiallyPosted" ? "Partially Posted" : (status || ""),
        batchRule: (c, batch) => (c === "NuclearLiquid" ? "Service date" : (c === "NuclearPowder" || batch) ? "FEFO" : "-"),
        capacity: v => (v == null ? "-" : `${Number(v)} mCi/Vial`),
        // Nuclear: "12 / 50 = 0.240 Vial"  |  Normal: "2 EA"
        postingQty: (cls, q, u, mci, cap, vials, postingQuantity, postingUnit) => {
            const nuclear = cls === "NuclearLiquid" || cls === "NuclearPowder";
            if (nuclear && mci != null && cap != null && vials != null) { return `${Number(mci)} / ${Number(cap)} = ${Number(vials).toFixed(3)} Vial`; }
            const quantity = postingQuantity == null ? q : postingQuantity;
            const unit = postingUnit || u;
            return quantity == null ? "-" : `${Number(quantity)} ${unit || ""}`.trim();
        },
        statusState: s => STATE[s] || "None",
        sessionStatusText: s => s === "Cancellation Review Required" ? "Cancellation Required" : (s || ""),
        caseStatusState: s => s === "Posted" ? "Information" : (STATE[s] || "None"),
        casePostingHistoryDisplay: (history, document, year, item) => history || (document ? `Current SAP document\nOriginal: ${document}/${year || ""}${item ? ` · Item(s) ${item}` : ""}` : ""),
        casePostingHistoryTooltip: (history, document, year, item) => history || (document ? `Current posting\nOriginal SAP document: ${document}/${year || ""}${item ? ` · Item(s) ${item}` : ""}` : ""),
        hasPostingHistory: (historyData, historyText, document) => postingHistoryEntries(historyData).length > 0 || !!historyText || !!document,
        postingHistorySummary: (historyData, version, status, historyText, document) => {
            const entries = postingHistoryEntries(historyData);
            const hasHistory = entries.length > 0 || !!historyText || !!document;
            if (!hasHistory) return "";
            const count = entries.length || Number(version || 1);
            return `${count} ${count === 1 ? "cycle" : "cycles"}`;
        },
        casePostingHistoryState: status => status === "Reversed" ? "Warning"
            : status === "Posted" ? "Information" : (STATE[status] || "None"),
        cancelledText: v => (v === true || v === "true" || v === "X" || v === "x" || v === 1 || v === "1") ? "Cancelled" : "Active",
        cancelledState: v => (v === true || v === "true" || v === "X" || v === "x" || v === 1 || v === "1") ? "Error" : "Success",
        sapDoc: (d, y, i) => (d ? `${d}/${y || ""}${i ? "/" + i : ""}` : "")
    };
});
