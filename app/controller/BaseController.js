sap.ui.define([
    "sap/ui/core/mvc/Controller", "sap/m/MessageBox", "sap/ui/core/Fragment", "sap/ui/model/json/JSONModel"
], function (Controller, MessageBox, Fragment, JSONModel) {
    "use strict";

    const documentReference = (document, year, items) => {
        const reference = document ? `${document}/${year || "—"}` : "—";
        const list = Array.isArray(items) ? items.filter(Boolean) : items ? String(items).split(",").map(value => value.trim()).filter(Boolean) : [];
        return list.length ? `${reference} · Item${list.length === 1 ? "" : "s"} ${list.join(", ")}` : reference;
    };

    const postingDateLabel = value => value ? `Posting date: ${String(value).slice(0, 10)}` : "";

    function parsePostingHistory(raw) {
        if (Array.isArray(raw)) return raw;
        if (typeof raw !== "string" || !raw.trim()) return [];
        const source = raw.trim();
        const candidates = [source];
        const firstArray = source.indexOf("[");
        const lastArray = source.lastIndexOf("]");
        if (firstArray >= 0 && lastArray > firstArray) candidates.push(source.slice(firstArray, lastArray + 1));
        for (const candidate of candidates) {
            try {
                const parsed = JSON.parse(candidate);
                if (Array.isArray(parsed)) return parsed;
            } catch (error) { /* Try the embedded array form before falling back to legacy text. */ }
        }
        return [];
    }

    function normalizePostingHistory(payload) {
        const raw = payload.PostingHistoryData ?? payload.SAPDocumentHistoryData;
        const legacyText = payload.SAPDocumentHistory || payload.PostingHistoryDisplay
            || payload.PostingHistoryTooltip || "";
        let entries = parsePostingHistory(raw);

        if (!entries.length && (payload.SAPMaterialDocument || legacyText)) {
            entries = [{
                PostingVersion: payload.PostingVersion || 1,
                Current: payload.Status === "Posted",
                Status: payload.Status || "Posted",
                OriginalDocument: payload.SAPMaterialDocument || "",
                OriginalDocumentYear: payload.SAPMaterialDocumentYear || "",
                OriginalDocumentItems: payload.SAPMaterialDocumentItem ? [payload.SAPMaterialDocumentItem] : [],
                OriginalPostingDate: payload.PostingDate || "",
                LegacyText: legacyText
            }];
        }

        return entries.map(entry => {
            const status = String(entry.Status || "Unknown");
            const current = entry.Current === true || entry.IsCurrent === true;
            const rawItemCancellations = entry.ItemCancellations || entry.Cancellations;
            const itemCancellations = Array.isArray(rawItemCancellations) ? rawItemCancellations : [];
            const originalItems = entry.OriginalDocumentItems || (entry.OriginalDocumentItem ? [entry.OriginalDocumentItem] : []);
            return {
                Heading: `Posting cycle v${entry.PostingVersion || 1}`,
                StatusText: current ? "Current · Posted" : status,
                StatusState: current || status === "Posted" ? (current ? "Success" : "Information")
                    : ["Reversed", "Cancelled"].includes(status) ? "Warning"
                        : ["Failed", "Uncertain"].includes(status) ? "Error" : "Information",
                OriginalDocument: entry.OriginalDocument,
                OriginalDocumentYear: entry.OriginalDocumentYear,
                OriginalDocumentItems: Array.isArray(originalItems) ? originalItems : String(originalItems).split(","),
                OriginalReference: documentReference(entry.OriginalDocument, entry.OriginalDocumentYear, originalItems),
                HasOriginalReference: !!entry.OriginalDocument,
                OriginalPostingDate: postingDateLabel(entry.OriginalPostingDate),
                HasOriginalPostingDate: !!entry.OriginalPostingDate,
                ReversalReference: entry.ReversalDocument
                    ? documentReference(entry.ReversalDocument, entry.ReversalDocumentYear,
                        entry.ReversalDocumentItem ? [entry.ReversalDocumentItem] : []) : "",
                HasReversalReference: !!entry.ReversalDocument,
                ReversalPostingDate: postingDateLabel(entry.ReversalPostingDate),
                HasReversalPostingDate: !!entry.ReversalPostingDate,
                LegacyText: entry.LegacyText || "",
                HasItemCancellations: itemCancellations.length > 0,
                ItemCancellations: itemCancellations.map(cancellation => ({
                    Heading: `Original item ${cancellation.OriginalDocumentItem || "—"} · ${cancellation.Status || "Unknown"}`,
                    StatusState: cancellation.Status === "Cancelled" ? "Warning"
                        : ["Failed", "Uncertain"].includes(cancellation.Status) ? "Error" : "Information",
                    ReversalReference: cancellation.ReversalDocument
                        ? documentReference(cancellation.ReversalDocument, cancellation.ReversalDocumentYear,
                            cancellation.ReversalDocumentItem ? [cancellation.ReversalDocumentItem] : []) : "",
                    ReversalPostingDate: postingDateLabel(cancellation.ReversalPostingDate),
                    Message: cancellation.Message || cancellation.Reason || ""
                }))
            };
        });
    }

    return Controller.extend("aaml.material.controller.BaseController", {
        /** OData model. The view is not attached to the component yet inside onInit, so fall back to the owner component's model. */
        getODataModel: function () { return this.getView().getModel() || this.getOwnerComponent().getModel(); },

        /** Re-request every table bound in this view, so data posted elsewhere shows up without a browser refresh. */
        refreshLists: function () {
            this.getView().findAggregatedObjects(true, c => c.isA("sap.m.ListBase")).forEach(list => {
                const b = list.getBinding("items");
                if (b) { b.refresh(); }
            });
        },

        /** Refresh this view's tables each time one of the given routes is displayed (views are cached by the NavContainer). */
        refreshOnRoute: function (routeNames) {
            const router = this.getOwnerComponent().getRouter();
            routeNames.forEach(n => router.getRoute(n).attachPatternMatched(() => this.refreshLists()));
        },

        /** Notify the report that a persisted consumption change is available. */
        notifyMaterialReportChanged: function (source, details) {
            this.getOwnerComponent().getEventBus().publish("materialConsumption", "changed", {
                source: source === "case" || source === "shared" ? source : "all",
                details: details || null
            });
        },

        getText: function (key, args) { return this.getOwnerComponent().getModel("i18n").getResourceBundle().getText(key, args); },

        openPostingHistory: async function (oEvent, payload, contextText) {
            const cycles = normalizePostingHistory(payload || {});
            if (!cycles.length) return;
            if (!this._postingHistoryPopover) {
                this._postingHistoryPopoverPromise ||= Fragment.load({
                    id: this.getView().getId(),
                    name: "aaml.material.view.fragments.PostingHistory",
                    controller: this
                }).then(popover => {
                    this._postingHistoryPopover = popover;
                    this.getView().addDependent(popover);
                    return popover;
                }).finally(() => { this._postingHistoryPopoverPromise = null; });
            }
            const popover = this._postingHistoryPopover || await this._postingHistoryPopoverPromise;
            const source = oEvent.getSource();
            if (popover.isOpen() && this._postingHistoryAnchorId === source.getId()) {
                popover.close();
                this._postingHistoryAnchorId = null;
                return;
            }
            const history = new JSONModel({ Context: contextText || "", Cycles: cycles });
            popover.setModel(history, "postingHistory");
            popover.openBy(source);
            this._postingHistoryAnchorId = source.getId();
            return history;
        },

        /** Call an unbound OData V4 action; resolves to the result object. */
        callAction: async function (name, params) {
            // Long running CAP actions must not be wrapped in the model's
            // automatic $batch request: the batch endpoint can time out while
            // SAP work is still running. Send each action as its own request.
            const op = this.getODataModel().bindContext(`/${name}(...)`, undefined, { $$groupId: "$direct" });
            Object.entries(params).forEach(([k, v]) => op.setParameter(k, v));
            await op.execute();
            const resultContext = op.getBoundContext();
            return resultContext ? await resultContext.requestObject() : undefined;
        },

        /** Call an unbound OData V4 function using a deferred operation binding. */
        callFunction: async function (name, params, groupId) {
            const bindingParameters = { $$groupId: groupId || "$direct" };
            const op = this.getODataModel().bindContext(`/${name}(...)`, undefined, bindingParameters);
            Object.entries(params || {}).forEach(([key, value]) => op.setParameter(key, value));
            await op.execute();
            return op.getBoundContext().getObject();
        },

        showError: function (e) { MessageBox.error(e && e.message ? e.message : String(e)); }
    });
});
