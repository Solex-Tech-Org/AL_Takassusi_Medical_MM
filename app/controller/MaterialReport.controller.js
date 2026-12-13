sap.ui.define([
    "aaml/material/controller/BaseController",
    "aaml/material/model/formatter",
    "sap/ui/model/json/JSONModel",
    "sap/ui/model/Filter",
    "sap/ui/model/FilterOperator",
    "sap/m/MessageBox",
    "sap/m/MessageToast",
    "sap/m/Dialog",
    "sap/m/Text",
    "sap/m/Button",
    "sap/ui/Device"
], function (BaseController, formatter, JSONModel, Filter, FilterOperator, MessageBox, MessageToast, Dialog, Text, Button, Device) {
    "use strict";

    const toIsoDate = date => {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const day = String(date.getDate()).padStart(2, "0");
        return `${year}-${month}-${day}`;
    };

    const defaultReportDateRange = () => {
        const today = new Date();
        const fromDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29);
        return { fromDate: toIsoDate(fromDate), toDate: toIsoDate(today) };
    };

    const isIsoDate = value => {
        const date = String(value || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { return false; }
        const parsed = new Date(`${date}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
    };

    const isCancelled = value => value === true || value === "true" || value === "X" || value === "x" || value === 1 || value === "1";
    const documentKey = row => `${row.MaterialDocumentYear || ""}|${row.MaterialDocument || ""}`;
    const normalizedItem = value => String(value || "").trim().replace(/^0+(?=\d)/, "");
    const sapItemKey = (document, year, item) => `${String(year || "").trim()}|${String(document || "").trim()}|${normalizedItem(item)}`;
    const normalizedMaterial = value => String(value || "").trim().toLocaleUpperCase().replace(/^0+(?=\d)/, "");
    const referenceItems = value => Array.isArray(value) ? value.map(String) : String(value || "").split(/[,;\s]+/).filter(Boolean);
    const docText = row => String(row.MaterialDocumentHeaderText || "").trim();
    const isWaitingOrError = status => !["Posted", "Reversed", "Excluded"].includes(String(status || ""));

    async function mapWithConcurrency(items, concurrency, mapper) {
        const results = new Array(items.length);
        let nextIndex = 0;
        const worker = async () => {
            while (nextIndex < items.length) {
                const index = nextIndex++;
                results[index] = await mapper(items[index], index);
            }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
        return results;
    }

    function sharedBatchInformation(row) {
        let allocations = row?.BatchAllocationsJson || [];
        if (typeof allocations === "string") {
            try { allocations = JSON.parse(allocations); } catch { allocations = []; }
        }
        if (!Array.isArray(allocations)) { allocations = []; }

        const batches = [...new Set(allocations.map(allocation => String(allocation.Batch || "").trim()).filter(Boolean))];
        const batchExpiryDetails = allocations.map(allocation => {
            const batch = String(allocation.Batch || "").trim();
            if (!batch) { return ""; }
            const quantity = Number(allocation.Quantity);
            const amount = Number.isFinite(quantity) ? String(Number(quantity.toFixed(3))) : String(allocation.Quantity || "");
            const unit = String(row.ConsumptionUnit || "").trim();
            const sledValue = allocation.ShelfLifeExpirationDate || allocation.SLED || "";
            const sled = sledValue ? ` (SLED ${sledValue})` : "";
            const sapItem = allocation.SAPMaterialDocumentItem ? ` · SAP item ${allocation.SAPMaterialDocumentItem}` : "";
            return `${batch}: ${amount}${unit ? ` ${unit}` : ""}${sled}${sapItem}`;
        }).filter(Boolean).join("; ");

        return {
            Batch: batches.join(","),
            BatchExpiryDetails: batchExpiryDetails
        };
    }

    function sourceOf(row) {
        const text = docText(row).toUpperCase();
        if (text.startsWith("AAML SN ")) { return "Shared Nursing"; }
        if (String(row.ProductType || "").trim().toUpperCase() === "Z008") { return "Shared Nursing"; }
        if (text.startsWith("AAML NM WASTE")) { return "NM Waste"; }
        if (String(row.CaseId || "").trim()) { return "Case Consumption"; }
        if (/^AAML\s+(NORMAL|NM\s+CONSUMPTION|NUCLEARCONSUMPTION)\b/.test(text)) { return "Case Consumption"; }
        return "Other S/4";
    }

    function contextFromHeader(row, source) {
        const text = docText(row);
        if (source === "Shared Nursing") {
            const match = /^AAML\s+SN\s+([^/\s]+)\/([^\s-]+)/i.exec(text);
            return { Hospital: match?.[1] || "", Modality: match?.[2] || "" };
        }
        let caseId = String(row.CaseId || "").trim();
        if (!caseId) {
            const normalCase = /^AAML\s+Normal\s+(?!Consumption\b)([^\s]+)/i.exec(text);
            const nuclearCase = /^AAML\s+NuclearConsumption\s+([^\s]+)/i.exec(text);
            caseId = normalCase?.[1] || nuclearCase?.[1] || "";
        }
        return { Hospital: "", Modality: "", CaseId: caseId };
    }

    return BaseController.extend("aaml.material.controller.MaterialReport", {
        formatter: formatter,

        onInit: function () {
            const component = this.getOwnerComponent();
            const router = component.getRouter();
            this._reportEventBus = component.getEventBus();
            this._reportEventBus.subscribe("materialConsumption", "changed", this._onMaterialConsumptionChanged, this);
            router.attachRouteMatched(this._onApplicationRouteMatched, this);
            this._isReportRouteActive = router.getHashChanger().getHash().replace(/^\/+/, "").split(/[/?]/)[0] === "report";

            const { fromDate, toDate } = defaultReportDateRange();
            this.getView().setModel(new JSONModel({
                SourceItems: [],
                Items: [],
                AllConsumption: [],
                ApplicationRows: [],
                WasteRows: [],
                ReversalRows: [],
                Documents: [],
                DocumentsSourceRows: [],
                DocumentsCaseRows: [],
                DocumentsSharedRows: [],
                DocumentsCaseCount: "0",
                DocumentsSharedCount: "0",
                documentSourceTab: "",
                WaitingSharedErrors: [],
                WaitingCaseErrors: [],
                WaitingSharedErrorsCount: "0",
                WaitingCaseErrorsCount: "0",
                consumptionSourceTab: "",
                reversalSourceTab: "",
                ConsumptionSourceRows: [],
                ConsumptionCaseRows: [],
                ConsumptionSharedRows: [],
                ConsumptionCaseCount: "0",
                ConsumptionSharedCount: "0",
                ReversalSourceRows: [],
                ReversalCaseCount: "0",
                ReversalSharedCount: "0",
                NMWaste: [],
                Reversals: [],
                SharedNursing: [],
                HospitalOptions: [],
                ModalityOptions: [],
                StatusOptions: [],
                sourceWarning: "",
                selectedTab: "history",
                waitingErrorTab: "",
                count: 0,
                busy: false,
                fromDate,
                toDate
            }), "sapReport");
            this.byId("sapDateFrom").setValue(fromDate);
            this.byId("sapDateTo").setValue(toDate);
            // The report view is cached by the router. Load it only when it is
            // the active page; route matching handles later visits.
            Promise.resolve().then(() => {
                if (this._isReportRouteActive && !this._reportHasLoaded) this.onSearchSap(true);
            });
        },

        _onApplicationRouteMatched: function (event) {
            const isReportRoute = event.getParameter("name") === "materialReport";
            this._isReportRouteActive = isReportRoute;
            const vm = this.getView().getModel("sapReport");
            if (isReportRoute && (!this._reportHasLoaded || this._reportNeedsRefresh)) {
                if (vm.getProperty("/busy")) {
                    if (this._reportNeedsRefresh) this._refreshAfterBusy = true;
                } else {
                    this.onSearchSap(true, this._reportRefreshScope);
                }
            }
        },

        _onMaterialConsumptionChanged: function (channel, eventId, data) {
            const incomingScope = data && (data.source === "case" || data.source === "shared") ? data.source : "all";
            this._reportRefreshScope = this._mergeReportRefreshScope(this._reportRefreshScope, incomingScope);
            this._reportRefreshDetails = this._mergeReportRefreshDetails(
                this._reportRefreshDetails,
                data && data.details
            );
            this._reportNeedsRefresh = true;
            if (this._isReportRouteActive) {
                this.onSearchSap(true, this._reportRefreshScope);
            }
        },

        onExit: function () {
            if (this._reportEventBus) {
                this._reportEventBus.unsubscribe("materialConsumption", "changed", this._onMaterialConsumptionChanged, this);
            }
            this.getOwnerComponent().getRouter().detachRouteMatched(this._onApplicationRouteMatched, this);
        },

        _readReportRows: async function (entityName, dateField, fromDate, toDate, extraFilters) {
            const filters = (extraFilters || []).slice();
            if (dateField) { filters.push(new Filter(dateField, FilterOperator.BT, fromDate, toDate)); }
            const binding = this.getODataModel().bindList(`/${entityName}`, undefined, undefined, filters);
            const rows = [];
            let offset = 0;
            try {
                while (true) {
                    const contexts = await binding.requestContexts(offset, 500);
                    rows.push(...contexts.map(context => context.getObject()));
                    if (contexts.length < 500) { break; }
                    offset += contexts.length;
                }
                return rows;
            } finally {
                binding.destroy();
            }
        },

        onSearchSap: function (silent, requestedScope) {
            // Route matching, startup, and refresh events can land together.
            // Share one request and queue only a refresh caused by a mutation.
            if (this._reportLoadPromise) {
                if (this._reportNeedsRefresh || silent !== true) this._refreshAfterBusy = true;
                if (silent !== true) this._reportRefreshScope = "all";
                return this._reportLoadPromise;
            }
            const scope = silent === true ? (requestedScope || this._reportRefreshScope) : "all";
            const refreshDetails = silent === true ? (this._reportRefreshDetails || {}) : {};
            this._reportRefreshScope = null;
            this._reportRefreshDetails = null;
            this._reportNeedsRefresh = false;
            this._refreshAfterBusy = false;
            const isScopedRefresh = (scope === "case" || scope === "shared")
                && this._reportData && this._reportSapRows && this._reportDateRange;
            const loadPromise = isScopedRefresh
                ? this._refreshReportSource(scope, refreshDetails)
                : this._loadReportData(silent);
            this._reportLoadPromise = loadPromise.finally(() => {
                this._reportLoadPromise = null;
            });
            return this._reportLoadPromise;
        },

        _mergeReportRefreshScope: function (current, incoming) {
            if (!current) return incoming;
            if (current === "all" || incoming === "all" || current !== incoming) return "all";
            return current;
        },

        _mergeReportRefreshDetails: function (current, incoming) {
            const mergeValues = key => [...new Set([
                ...(Array.isArray(current?.[key]) ? current[key] : []),
                ...(Array.isArray(incoming?.[key]) ? incoming[key] : [])
            ].map(value => String(value || "").trim()).filter(Boolean))];
            const refreshSap = current == null && incoming == null
                ? false
                : current == null
                    ? incoming?.refreshSap !== false
                    : incoming == null
                        ? current.refreshSap === true
                        : current.refreshSap !== false || incoming.refreshSap !== false;
            return {
                recordIds: mergeValues("recordIds"),
                transactionNos: mergeValues("transactionNos"),
                sessionIds: mergeValues("sessionIds"),
                serviceRanges: [...(current?.serviceRanges || []), ...(incoming?.serviceRanges || [])]
                    .filter(range => range?.fromDate && range?.toDate)
                    .filter((range, index, ranges) => ranges.findIndex(candidate =>
                        candidate.fromDate === range.fromDate && candidate.toDate === range.toDate
                    ) === index),
                refreshSap
            };
        },

        _scheduleQueuedReportRefresh: function () {
            if (this._refreshAfterBusy && this._isReportRouteActive) {
                this._refreshAfterBusy = false;
                setTimeout(() => this.onSearchSap(true, this._reportRefreshScope), 0);
            }
        },

        _updateReportFilterOptions: function (rows) {
            const vm = this.getView().getModel("sapReport");
            const makeOptions = values => [{ key: "__ALL__", text: this.getText("filterAll") }, ...[...new Set(values.map(value => String(value || "").trim()).filter(Boolean))]
                .sort((a, b) => a.localeCompare(b))
                .map(value => ({ key: value, text: value }))];
            vm.setProperty("/HospitalOptions", makeOptions(rows.map(row => row.Hospital)));
            vm.setProperty("/ModalityOptions", makeOptions(rows.map(row => row.Modality)));
            vm.setProperty("/StatusOptions", makeOptions(rows.flatMap(row => [row.ApplicationStatus, row.SAPStatus, row.Status])));
            ["sapHospital", "sapModality", "sapStatus"].forEach(id => {
                const control = this.byId(id);
                if (!control.getSelectedKey()) control.setSelectedKey("__ALL__");
            });
        },

        _mergeCancelledSapState: function (sapRows, reportData, scope) {
            const cancellationRows = scope === "case" ? (reportData.itemCancellations || [])
                : scope === "shared" ? (reportData.sharedItemCancellations || [])
                    : [...(reportData.itemCancellations || []), ...(reportData.sharedItemCancellations || [])];
            const cancellations = cancellationRows.filter(row =>
                ["cancelled", "reversed"].includes(String(row.Status || "").toLowerCase()));
            if (!cancellations.length) return sapRows || [];
            const byItem = new Map(cancellations.map(row => [
                sapItemKey(row.OriginalDocument, row.OriginalDocumentYear, row.OriginalDocumentItem), row
            ]));
            return (sapRows || []).map(row => {
                const cancellation = byItem.get(sapItemKey(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem));
                return cancellation ? {
                    ...row,
                    GoodsMovementIsCancelled: true,
                    ReversalDocument: cancellation.ReversalDocument || row.ReversalDocument || "",
                    ReversalDocumentYear: cancellation.ReversalDocumentYear || row.ReversalDocumentYear || "",
                    ReversalDocumentItem: cancellation.ReversalDocumentItem || row.ReversalDocumentItem || "",
                    ReversalPostingDate: cancellation.ReversalPostingDate || row.ReversalPostingDate || ""
                } : row;
            });
        },

        _refreshReportSource: async function (scope, refreshDetails) {
            const vm = this.getView().getModel("sapReport");
            const fromDate = this.byId("sapDateFrom").getValue().trim();
            const toDate = this.byId("sapDateTo").getValue().trim();
            const cachedRange = this._reportDateRange || {};
            if (!isIsoDate(fromDate) || !isIsoDate(toDate) || fromDate > toDate
                || cachedRange.fromDate !== fromDate || cachedRange.toDate !== toDate) {
                return this._loadReportData(true);
            }

            try {
                const sourceName = scope === "case" ? "Case Consumption" : "Shared Nursing";
                const previousReportData = this._reportData;
                const sourceFilter = new Filter("Source", FilterOperator.EQ, sourceName);
                const previousRows = (previousReportData.appRows || []).filter(row => row.Source === sourceName);
                const refreshedRows = await this._readReportRows(
                    "MaterialConsumptionReport", "ServiceDate", fromDate, toDate, [sourceFilter]
                );
                const requestedIds = new Set((refreshDetails?.recordIds || []).map(id => String(id)));
                const transactionNos = new Set((refreshDetails?.transactionNos || []).map(number => String(number)));
                const sessionIds = new Set((refreshDetails?.sessionIds || []).map(id => String(id)));
                const serviceRanges = refreshDetails?.serviceRanges || [];
                const isRefreshTarget = row => requestedIds.has(String(row.ID || ""))
                    || transactionNos.has(String(row.TransactionNo || ""))
                    || serviceRanges.some(range => {
                        const serviceDate = String(row.ServiceDate || "").slice(0, 10);
                        return serviceDate && serviceDate >= range.fromDate && serviceDate <= range.toDate;
                    });
                const targetRows = [...previousRows, ...refreshedRows].filter(isRefreshTarget);
                const targetIds = new Set([
                    ...requestedIds,
                    ...targetRows.map(row => String(row.ID || "")).filter(Boolean)
                ]);
                const auditIds = refreshDetails?.refreshSap === false ? [] : [...targetIds];
                const outOfRangeNuclearRows = scope === "case" ? previousRows.filter(row => {
                    const serviceDate = String(row.ServiceDate || "").slice(0, 10);
                    return ["NuclearLiquid", "NuclearPowder"].includes(row.MaterialClass)
                        && serviceDate && (serviceDate < fromDate || serviceDate > toDate);
                }) : [];
                const reportData = { ...this._reportData };
                reportData.appRows = [
                    ...(reportData.appRows || []).filter(row => row.Source !== sourceName),
                    ...outOfRangeNuclearRows,
                    ...refreshedRows
                ];
                if (scope === "case") {
                    const normalized = value => String(value || "").trim().toLocaleUpperCase();
                    const normalizedMaterial = value => normalized(value).replace(/^0+(?=\d)/, "");
                    const reportKey = (caseId, material) => `${normalized(caseId)}|${normalizedMaterial(material)}`;
                    const caseKeys = new Set(reportData.appRows.filter(row => row.Source === "Case Consumption")
                        .map(row => reportKey(row.CaseId, row.Material)));
                    const unmatchedCaseIds = [...new Set((this._reportSapRows || [])
                        .filter(row => sourceOf(row) === "NM Waste" && row.CaseId
                            && !caseKeys.has(reportKey(row.CaseId, row.Material)))
                        .map(row => String(row.CaseId).trim()).filter(Boolean))];
                    for (let index = 0; index < unmatchedCaseIds.length; index += 60) {
                        const batch = unmatchedCaseIds.slice(index, index + 60);
                        const filter = new Filter({
                            filters: batch.map(caseId => new Filter("CaseId", FilterOperator.EQ, caseId)),
                            and: false
                        });
                        const nuclearRows = await this._readReportRows("NuclearDetails", undefined, undefined, undefined, [filter]);
                        const rowsById = new Map(reportData.appRows.map(row => [String(row.ID || ""), row]));
                        nuclearRows.forEach(row => {
                            const id = String(row.ID || "");
                            rowsById.set(id, { ...(rowsById.get(id) || {}), ...row, Source: "Case Consumption" });
                        });
                        reportData.appRows = [...rowsById.values()];
                    }
                    const batches = [];
                    for (let index = 0; index < auditIds.length; index += 60) batches.push(auditIds.slice(index, index + 60));
                    const pages = await mapWithConcurrency(batches, 4, async batch => {
                        const filter = new Filter({
                            filters: batch.map(id => new Filter("Request_ID", FilterOperator.EQ, id)),
                            and: false
                        });
                        return Promise.all([
                            this._readReportRows("CasePostingHistory", undefined, undefined, undefined, [filter]),
                            this._readReportRows("CaseItemCancellationReport", undefined, undefined, undefined, [filter])
                        ]);
                    });
                    reportData.history = (reportData.history || []).filter(row => !auditIds.includes(row.Request_ID));
                    reportData.itemCancellations = (reportData.itemCancellations || []).filter(row => !auditIds.includes(row.Request_ID));
                    pages.forEach(([history, cancellations]) => {
                        reportData.history.push(...history);
                        reportData.itemCancellations.push(...cancellations);
                    });
                } else {
                    try {
                        const transactionResult = await this.callFunction(
                            "listSharedTransactionsForPeriod", { fromDate, toDate }, "$direct"
                        );
                        reportData.sharedTransactions = Array.isArray(transactionResult)
                            ? transactionResult
                            : (transactionResult && (transactionResult.value || transactionResult.Items)) || [];
                    } catch (sharedError) {
                        console.warn("Shared Nursing transaction references could not be refreshed", sharedError);
                        reportData.sharedTransactions = previousReportData.sharedTransactions || [];
                    }
                    const batches = [];
                    for (let index = 0; index < auditIds.length; index += 60) batches.push(auditIds.slice(index, index + 60));
                    const pages = await mapWithConcurrency(batches, 4, async batch => {
                        const filter = new Filter({
                            filters: batch.map(id => new Filter("SharedItem_ID", FilterOperator.EQ, id)),
                            and: false
                        });
                        return this._readReportRows("SharedItemCancellationReport", undefined, undefined, undefined, [filter]);
                    });
                    reportData.sharedItemCancellations = (reportData.sharedItemCancellations || [])
                        .filter(row => !auditIds.includes(row.SharedItem_ID))
                        .concat(...pages);
                }
                if (scope === "case" && sessionIds.size) {
                    const sessionFilter = new Filter({
                        filters: [...sessionIds].map(id => new Filter("Session_ID", FilterOperator.EQ, id)),
                        and: false
                    });
                    const updatedDocumentCancellations = await this._readReportRows(
                        "DocumentCancellationReport", undefined, undefined, undefined, [sessionFilter]
                    );
                    reportData.documentCancellations = [
                        ...(reportData.documentCancellations || []).filter(row => !sessionIds.has(String(row.Session_ID || ""))),
                        ...updatedDocumentCancellations
                    ];
                }

                this._reportData = reportData;
                this._reportDateRange = { fromDate, toDate };
                let sapRows = this._reportSapRows || [];
                if (refreshDetails?.refreshSap !== false && (targetIds.size || sessionIds.size)) {
                    const documentReferences = new Map();
                    const addReference = (document, year) => {
                        const normalizedDocument = String(document || "").trim();
                        const normalizedYear = String(year || "").trim();
                        if (normalizedDocument && /^\d{4}$/.test(normalizedYear)) {
                            documentReferences.set(`${normalizedYear}|${normalizedDocument}`, {
                                MaterialDocument: normalizedDocument,
                                MaterialDocumentYear: normalizedYear
                            });
                        }
                    };
                    targetRows.forEach(row => addReference(row.SAPMaterialDocument, row.SAPMaterialDocumentYear));
                    const isTargetCancellation = row => targetIds.has(String(row.Request_ID || row.SharedItem_ID || ""));
                    const targetHistory = (reportData.history || []).filter(row => targetIds.has(String(row.Request_ID || "")));
                    targetHistory.forEach(row => addReference(row.OriginalDocument, row.OriginalDocumentYear));
                    const targetCancellations = [
                        ...(reportData.itemCancellations || []),
                        ...(reportData.sharedItemCancellations || [])
                    ].filter(isTargetCancellation);
                    targetCancellations.forEach(row => {
                        addReference(row.OriginalDocument, row.OriginalDocumentYear);
                        addReference(row.ReversalDocument, row.ReversalDocumentYear);
                    });
                    (reportData.documentCancellations || [])
                        .filter(row => sessionIds.has(String(row.Session_ID || "")))
                        .forEach(row => {
                            addReference(row.OriginalDocument, row.OriginalDocumentYear);
                            addReference(row.ReversalDocument, row.ReversalDocumentYear);
                        });
                    if (scope === "shared" && transactionNos.size) {
                        const transactionLists = [
                            ...(previousReportData.sharedTransactions || []),
                            ...(reportData.sharedTransactions || [])
                        ];
                        transactionLists.filter(row => transactionNos.has(String(row.TransactionNo || "")))
                            .forEach(row => String(row.SAPDocuments || "").split(/\s*,\s*/).forEach(reference => {
                                const match = /^([^/]+)\/(\d{4})$/.exec(reference.trim());
                                if (match) addReference(match[1], match[2]);
                            }));
                    }

                    if (documentReferences.size) {
                        try {
                            const references = [...documentReferences.values()];
                            const batches = [];
                            for (let index = 0; index < references.length; index += 25) {
                                batches.push(references.slice(index, index + 25));
                            }
                            const refreshedSapPages = await mapWithConcurrency(batches, 3, async batch => {
                                const result = await this.callFunction("readSapMaterialDocumentItemsByReferences", {
                                    documentReferences: JSON.stringify(batch)
                                }, "$direct");
                                return Array.isArray(result) ? result : (result && (result.value || result.Items)) || [];
                            });
                            const refreshedSapRows = refreshedSapPages.flat();
                            const replacedDocumentKeys = new Set([
                                ...documentReferences.keys(),
                                ...refreshedSapRows.map(documentKey)
                            ]);
                            sapRows = sapRows.filter(row => !replacedDocumentKeys.has(documentKey(row))).concat(refreshedSapRows);
                        } catch (sapRefreshError) {
                            console.warn("Changed SAP material documents could not be refreshed", sapRefreshError);
                        }
                    }
                }
                sapRows = this._mergeCancelledSapState(sapRows, reportData, scope);
                this._reportSapRows = sapRows;
                const rows = this._buildConsumptionRows(sapRows, reportData);
                rows.sort((a, b) => String(b.PostingDate || b.ServiceDate || "").localeCompare(String(a.PostingDate || a.ServiceDate || ""))
                    || documentKey(b).localeCompare(documentKey(a))
                    || Number(a.MaterialDocumentItem || 0) - Number(b.MaterialDocumentItem || 0));
                vm.setProperty("/SourceItems", rows);
                vm.setProperty("/ApplicationSourceRows", reportData.appRows);
                vm.setProperty("/WasteSourceRows", this._buildWasteRows(reportData, sapRows));
                vm.setProperty("/ReversalSourceRows", this._buildReversalRows(reportData, rows));
                this._updateReportFilterOptions(rows);
                this._applyReportFilters(scope);
                if (!this._refreshAfterBusy && !this._reportRefreshScope) this._reportNeedsRefresh = false;
            } catch (error) {
                this._reportNeedsRefresh = true;
                this.showError(error);
            } finally {
                this._reportHasLoaded = true;
                this._scheduleQueuedReportRefresh();
            }
        },

        _loadReportData: async function (silent) {
            const fromDate = this.byId("sapDateFrom").getValue().trim();
            const toDate = this.byId("sapDateTo").getValue().trim();
            if (!isIsoDate(fromDate) || !isIsoDate(toDate) || fromDate > toDate) {
                if (silent !== true) MessageBox.error(this.getText("sapSearchDatesRequired"));
                return;
            }

            const vm = this.getView().getModel("sapReport");
            const requestId = (this._reportRequestId || 0) + 1;
            this._reportRequestId = requestId;
            this._refreshAfterBusy = false;
            vm.setProperty("/busy", true);
            vm.setProperty("/sourceWarning", "");
            try {
                const warnings = [];
                let reportingReadFailed = false;
                const readReportRowsSafely = async (entityName, ...args) => {
                    try {
                        return await this._readReportRows(entityName, ...args);
                    } catch (reportError) {
                        reportingReadFailed = true;
                        console.warn(`Application reporting source ${entityName} could not be loaded`, reportError);
                        return [];
                    }
                };
                const sapRowsPromise = (async () => {
                    try {
                        const sapResult = await this.callFunction("readSapMaterialDocumentItems", {
                            fromDate,
                            toDate,
                            plant: "",
                            material: this.byId("sapMaterial").getValue().trim(),
                            movementType: ""
                        }, "$direct");
                        return Array.isArray(sapResult) ? sapResult : (sapResult && (sapResult.value || sapResult.Items)) || [];
                    } catch (sapError) {
                        console.warn("SAP material-document details could not be loaded", sapError);
                        warnings.push(this.getText("reportSapWarning"));
                        return [];
                    }
                })();
                const reportReadsPromise = Promise.all([
                    readReportRowsSafely("MaterialConsumptionReport", "ServiceDate", fromDate, toDate),
                    readReportRowsSafely("DailyCloses", "ServiceDate", fromDate, toDate),
                    readReportRowsSafely("DocumentCancellationReport", "OriginalPostingDate", fromDate, toDate),
                    readReportRowsSafely("Reversals")
                ]);
                const sharedTransactionsPromise = (async () => {
                    try {
                        const sharedResult = await this.callFunction(
                            "listSharedTransactionsForPeriod", { fromDate, toDate }, "$direct"
                        );
                        return Array.isArray(sharedResult)
                            ? sharedResult
                            : (sharedResult && (sharedResult.value || sharedResult.Items)) || [];
                    } catch (sharedError) {
                        console.warn("Shared Nursing transaction references could not be loaded", sharedError);
                        warnings.push(this.getText("reportSharedTransactionsWarning"));
                        return [];
                    }
                })();
                const [sapRows, baseReportRows, sharedTransactions] = await Promise.all([
                    sapRowsPromise, reportReadsPromise, sharedTransactionsPromise
                ]);
                const [appRows, dailyCloses, documentCancellations, reversals] = baseReportRows;
                let reportData = { appRows, dailyCloses, history: [], itemCancellations: [], sharedItemCancellations: [],
                    documentCancellations, reversals, waste: [], sharedTransactions };
                let history = [];
                let itemCancellations = [];
                const caseRequestIds = [...new Set(appRows.filter(row => row.Source === "Case Consumption").map(row => row.ID).filter(Boolean))];
                const caseBatches = [];
                for (let index = 0; index < caseRequestIds.length; index += 60) {
                    caseBatches.push(caseRequestIds.slice(index, index + 60));
                }
                const sharedItemIds = [...new Set(appRows
                    .filter(row => row.Source === "Shared Nursing")
                    .map(row => row.ID)
                    .filter(Boolean))];
                const sharedCancellationBatches = [];
                for (let index = 0; index < sharedItemIds.length; index += 60) {
                    sharedCancellationBatches.push(sharedItemIds.slice(index, index + 60));
                }
                const closeIds = [...new Set(dailyCloses.map(row => row.ID).filter(Boolean))];
                const closeBatches = [];
                for (let index = 0; index < closeIds.length; index += 60) {
                    closeBatches.push(closeIds.slice(index, index + 60));
                }
                const [caseBatchRows, sharedCancellationPages, wastePages] = await Promise.all([
                    mapWithConcurrency(caseBatches, 4, async batch => {
                        const requestFilter = new Filter({
                            filters: batch.map(id => new Filter("Request_ID", FilterOperator.EQ, id)),
                            and: false
                        });
                        return Promise.all([
                            readReportRowsSafely("CasePostingHistory", undefined, undefined, undefined, [requestFilter]),
                            readReportRowsSafely("CaseItemCancellationReport", undefined, undefined, undefined, [requestFilter])
                        ]);
                    }),
                    mapWithConcurrency(sharedCancellationBatches, 4, async batch => {
                        const itemFilter = new Filter({
                            filters: batch.map(id => new Filter("SharedItem_ID", FilterOperator.EQ, id)),
                            and: false
                        });
                        return readReportRowsSafely("SharedItemCancellationReport", undefined, undefined, undefined, [itemFilter]);
                    }),
                    mapWithConcurrency(closeBatches, 4, async batch => {
                        const byClose = new Filter({
                            filters: batch.map(id => new Filter("DailyClose_ID", FilterOperator.EQ, id)),
                            and: false
                        });
                        return readReportRowsSafely("WasteReport", undefined, undefined, undefined, [byClose]);
                    })
                ]);
                caseBatchRows.forEach(([historyPage, itemPage]) => {
                    history.push(...historyPage);
                    itemCancellations.push(...itemPage);
                });
                const sharedItemCancellations = sharedCancellationPages.flat();
                const waste = wastePages.flat();
                reportData = { appRows, dailyCloses, history, itemCancellations, sharedItemCancellations,
                    documentCancellations, reversals, waste, sharedTransactions };
                if (reportingReadFailed) {
                    warnings.push(this.getText("reportSourceWarning"));
                }
                if (reportingReadFailed) {
                    // Recover the NM Waste inputs independently; a failure in an
                    // unrelated reversal/history entity must not hide allocations.
                    try {
                        if (!reportData.dailyCloses.length) {
                            reportData.dailyCloses = await this._readReportRows("DailyCloses", "ServiceDate", fromDate, toDate);
                        }
                        const closeIds = [...new Set(reportData.dailyCloses.map(row => row.ID).filter(Boolean))];
                        if (!reportData.waste.length && closeIds.length) {
                            for (let index = 0; index < closeIds.length; index += 60) {
                                const batch = closeIds.slice(index, index + 60);
                                const byClose = new Filter({
                                    filters: batch.map(id => new Filter("DailyClose_ID", FilterOperator.EQ, id)),
                                    and: false
                                });
                                reportData.waste.push(...await this._readReportRows("WasteReport", undefined, undefined, undefined, [byClose]));
                            }
                        }
                    } catch (wasteRecoveryError) {
                        console.warn("NM Waste allocation data could not be recovered independently", wasteRecoveryError);
                    }
                }
                // MaterialConsumptionReport is a union view used by every report tab.
                // Match missing nuclear cases by the S/4 case ID, independent of the
                // service date: an NM waste posting can be in the selected posting-date
                // range even when its source case's service date is outside that range.
                const reportKey = (caseId, material) => `${String(caseId || "").trim().toLocaleUpperCase()}|${String(material || "").trim().toLocaleUpperCase().replace(/^0+(?=\d)/, "")}`;
                const caseKeys = new Set((reportData.appRows || [])
                    .filter(row => row.Source === "Case Consumption")
                    .map(row => reportKey(row.CaseId, row.Material)));
                const unmatchedCaseIds = [...new Set(sapRows
                    .filter(row => sourceOf(row) === "NM Waste" && row.CaseId
                        && !caseKeys.has(reportKey(row.CaseId, row.Material)))
                    .map(row => String(row.CaseId).trim())
                    .filter(Boolean))];
                reportData.nuclearDetailsReadFailed = false;
                const hasNmWasteItems = sapRows.some(row => sourceOf(row) === "NM Waste");
                if (unmatchedCaseIds.length || (hasNmWasteItems && !(reportData.appRows || []).some(row => row.Source === "Case Consumption"))) {
                    try {
                        let nuclearRows = [];
                        if (unmatchedCaseIds.length) {
                            for (let index = 0; index < unmatchedCaseIds.length; index += 60) {
                                const batch = unmatchedCaseIds.slice(index, index + 60);
                                const byCaseId = new Filter({
                                    filters: batch.map(caseId => new Filter("CaseId", FilterOperator.EQ, caseId)),
                                    and: false
                                });
                                nuclearRows.push(...await this._readReportRows("NuclearDetails", undefined, undefined, undefined, [byCaseId]));
                            }
                        } else {
                            nuclearRows = await this._readReportRows("NuclearDetails", "ServiceDate", fromDate, toDate);
                        }
                        if (nuclearRows.length) {
                            const rowsById = new Map((reportData.appRows || []).map(row => [String(row.ID || ""), row]));
                            nuclearRows.forEach(row => {
                                const id = String(row.ID || "");
                                const previous = rowsById.get(id) || {};
                                rowsById.set(id, { ...previous, ...row, Source: "Case Consumption" });
                            });
                            reportData.appRows = [...rowsById.values()];
                        }
                    } catch (nuclearError) {
                        reportData.nuclearDetailsReadFailed = true;
                        console.warn("Nuclear case details could not be loaded for the report", nuclearError);
                        warnings.push(this.getText("reportNuclearWarning"));
                    }
                }
                if (requestId !== this._reportRequestId) { return; }
                vm.setProperty("/sourceWarning", warnings.join(" "));

                if (requestId !== this._reportRequestId) { return; }

                const rows = this._buildConsumptionRows(sapRows, reportData);
                rows.sort((a, b) => String(b.PostingDate || b.ServiceDate || "").localeCompare(String(a.PostingDate || a.ServiceDate || ""))
                    || documentKey(b).localeCompare(documentKey(a))
                    || Number(a.MaterialDocumentItem || 0) - Number(b.MaterialDocumentItem || 0));
                vm.setProperty("/SourceItems", rows);
                vm.setProperty("/ApplicationSourceRows", reportData.appRows);
                vm.setProperty("/WasteSourceRows", this._buildWasteRows(reportData, sapRows));
                vm.setProperty("/ReversalSourceRows", this._buildReversalRows(reportData, rows));
                vm.setProperty("/reportDataAvailable", !vm.getProperty("/sourceWarning"));

                this._reportData = reportData;
                this._reportSapRows = sapRows;
                this._reportDateRange = { fromDate, toDate };
                this._updateReportFilterOptions(rows);
                vm.setProperty("/fromDate", fromDate);
                vm.setProperty("/toDate", toDate);
                const filteredRows = this._applyReportFilters();
                if (!filteredRows.length && silent !== true) { MessageToast.show(this.getText("sapNoResults")); }
                if (!this._refreshAfterBusy && !this._reportRefreshScope) this._reportNeedsRefresh = false;
            } catch (e) {
                if (requestId !== this._reportRequestId) { return; }
                this._reportNeedsRefresh = true;
                ["/SourceItems", "/Items", "/AllConsumption", "/ConsumptionSourceRows", "/ConsumptionCaseRows", "/ConsumptionSharedRows", "/Documents", "/DocumentsSourceRows", "/DocumentsCaseRows", "/DocumentsSharedRows", "/WaitingSharedErrors", "/WaitingCaseErrors", "/NMWaste", "/ReversalSourceRows", "/Reversals", "/SharedNursing"].forEach(path => vm.setProperty(path, []));
                vm.setProperty("/WaitingSharedErrorsCount", "0");
                vm.setProperty("/WaitingCaseErrorsCount", "0");
                vm.setProperty("/DocumentsCaseCount", "0");
                vm.setProperty("/DocumentsSharedCount", "0");
                vm.setProperty("/ConsumptionCaseCount", "0");
                vm.setProperty("/ConsumptionSharedCount", "0");
                vm.setProperty("/ReversalCaseCount", "0");
                vm.setProperty("/ReversalSharedCount", "0");
                ["/HospitalOptions", "/ModalityOptions", "/StatusOptions"].forEach(path => vm.setProperty(path, [{ key: "__ALL__", text: this.getText("filterAll") }]));
                vm.setProperty("/count", 0);
                this.showError(e);
            } finally {
                if (requestId === this._reportRequestId) {
                    this._reportHasLoaded = true;
                    vm.setProperty("/busy", false);
                    if (this._refreshAfterBusy && this._isReportRouteActive) {
                        this._scheduleQueuedReportRefresh();
                    }
                }
            }
        },

        onClearFilters: function () {
            const { fromDate, toDate } = defaultReportDateRange();
            this.byId("sapDateFrom").setValue(fromDate);
            this.byId("sapDateTo").setValue(toDate);
            this.byId("sapMaterial").setValue("");
            ["sapHospital", "sapModality", "sapStatus"].forEach(id => this.byId(id).setSelectedKey("__ALL__"));
            this.byId("sapDocument").setValue("");
            return this.onSearchSap();
        },

        onTabSelect: function (event) {
            this.getView().getModel("sapReport").setProperty("/selectedTab", event.getParameter("key"));
        },

        onOpenSharedWaitingErrors: function () {
            this.getView().getModel("sapReport").setProperty("/waitingErrorTab", "shared");
        },

        onOpenCaseWaitingErrors: function () {
            this.getView().getModel("sapReport").setProperty("/waitingErrorTab", "case");
        },

        onOpenSharedSapDocuments: function () {
            this._selectSapDocumentSource("shared");
        },

        onOpenCaseSapDocuments: function () {
            this._selectSapDocumentSource("case");
        },

        _selectSapDocumentSource: function (source) {
            const vm = this.getView().getModel("sapReport");
            const property = source === "case" ? "/DocumentsCaseRows" : "/DocumentsSharedRows";
            vm.setProperty("/documentSourceTab", source, null, true);
            vm.setProperty("/DocumentsSourceRows", vm.getProperty(property) || [], null, true);
        },

        onOpenSharedReversals: function () {
            this._selectReversalSource("shared");
        },

        onOpenCaseReversals: function () {
            this._selectReversalSource("case");
        },

        _selectReversalSource: function (source) {
            const vm = this.getView().getModel("sapReport");
            vm.setProperty("/reversalSourceTab", source);
            this._applyReportFilters();
        },

        onOpenCaseConsumptionItems: function () {
            this._selectConsumptionItemsSource("case");
        },

        onOpenSharedConsumptionItems: function () {
            this._selectConsumptionItemsSource("shared");
        },

        _selectConsumptionItemsSource: function (source) {
            const vm = this.getView().getModel("sapReport");
            const property = source === "case" ? "/ConsumptionCaseRows" : "/ConsumptionSharedRows";
            const rows = vm.getProperty(property) || [];
            // Queue the related model changes together so the large table only refreshes once.
            vm.setProperty("/consumptionSourceTab", source, null, true);
            vm.setProperty("/ConsumptionSourceRows", rows, null, true);
        },

        _buildConsumptionRows: function (sapRows, reportData) {
            const appRows = reportData.appRows || [];
            const appById = new Map(appRows.map(row => [String(row.ID || ""), row]));
            const sharedTransactionsByNumber = new Map((reportData.sharedTransactions || [])
                .filter(transaction => transaction.TransactionNo)
                .map(transaction => [String(transaction.TransactionNo), transaction]));
            const sharedTransactionsByDocument = new Map();
            const sharedTransactionsByIdPrefix = new Map();
            const addSharedDocumentTransaction = (document, year, transaction) => {
                const number = String(transaction?.TransactionNo || "").trim();
                const doc = String(document || "").trim();
                const docYear = String(year || "").trim();
                if (!number || !doc || !docYear) return;
                const key = `${docYear}|${doc}`;
                const existing = sharedTransactionsByDocument.get(key);
                if (!existing || !existing.TransactionNo) sharedTransactionsByDocument.set(key, transaction);
                else if (String(existing.TransactionNo) !== number) sharedTransactionsByDocument.set(key, null);
            };
            (reportData.sharedTransactions || []).forEach(transaction => {
                const idPrefix = String(transaction.ID || "").slice(0, 6).toUpperCase();
                if (idPrefix) {
                    const existingPrefix = sharedTransactionsByIdPrefix.get(idPrefix);
                    if (existingPrefix && existingPrefix.ID !== transaction.ID) {
                        sharedTransactionsByIdPrefix.set(idPrefix, null);
                    } else if (!sharedTransactionsByIdPrefix.has(idPrefix)) {
                        sharedTransactionsByIdPrefix.set(idPrefix, transaction);
                    }
                }
                String(transaction.SAPDocuments || "").split(/\s*,\s*/).filter(Boolean).forEach(reference => {
                    const match = /^([^/]+)\/(\d{4})$/.exec(reference.trim());
                    if (!match) { return; }
                    addSharedDocumentTransaction(match[1], match[2], transaction);
                });
            });
            (reportData.sharedItemCancellations || []).forEach(cancellation => {
                const appRow = appById.get(String(cancellation.SharedItem_ID || ""));
                const transaction = cancellation.TransactionNo
                    ? { ID: appRow?.ID || "", TransactionNo: cancellation.TransactionNo }
                    : appRow;
                addSharedDocumentTransaction(cancellation.OriginalDocument, cancellation.OriginalDocumentYear, transaction);
                addSharedDocumentTransaction(cancellation.ReversalDocument, cancellation.ReversalDocumentYear, transaction);
            });
            const wasteByKey = new Map((reportData.waste || []).map(row => [
                sapItemKey(row.SAPMaterialDocument, row.SAPMaterialDocumentYear, row.SAPMaterialDocumentItem), row
            ]));
            const candidatesByKey = new Map();
            const addCandidate = (key, appRow, applicationStatus) => {
                if (!key || !appRow) { return; }
                const list = candidatesByKey.get(key) || [];
                if (!list.some(candidate => candidate.appRow.ID === appRow.ID && candidate.applicationStatus === applicationStatus)) {
                    list.push({ appRow, applicationStatus: applicationStatus || appRow.Status || "" });
                }
                candidatesByKey.set(key, list);
            };
            appRows.forEach(appRow => addCandidate(sapItemKey(appRow.SAPMaterialDocument, appRow.SAPMaterialDocumentYear, appRow.SAPMaterialDocumentItem), appRow, appRow.Status));
            (reportData.history || []).forEach(history => {
                const appRow = appById.get(String(history.Request_ID || ""));
                referenceItems(history.OriginalDocumentItems || history.OriginalDocumentItem).forEach(item =>
                    addCandidate(sapItemKey(history.OriginalDocument, history.OriginalDocumentYear, item), appRow, history.Status));
            });
            (reportData.itemCancellations || []).forEach(cancellation => {
                const appRow = appById.get(String(cancellation.Request_ID || ""));
                const appState = cancellation.Status === "Cancelled" ? "Reversed" : appRow?.Status;
                addCandidate(sapItemKey(cancellation.OriginalDocument, cancellation.OriginalDocumentYear, cancellation.OriginalDocumentItem), appRow, appState);
                addCandidate(sapItemKey(cancellation.ReversalDocument, cancellation.ReversalDocumentYear, cancellation.ReversalDocumentItem), appRow, "Reversed");
            });
            (reportData.sharedItemCancellations || []).forEach(cancellation => {
                const appRow = appById.get(String(cancellation.SharedItem_ID || ""));
                const appState = cancellation.Status === "Cancelled" ? "Reversed" : appRow?.Status;
                addCandidate(sapItemKey(cancellation.OriginalDocument, cancellation.OriginalDocumentYear, cancellation.OriginalDocumentItem), appRow, appState);
                addCandidate(sapItemKey(cancellation.ReversalDocument, cancellation.ReversalDocumentYear, cancellation.ReversalDocumentItem), appRow, "Reversed");
            });

            const appRowsBySapDocument = new Map();
            appRows.forEach(appRow => {
                const document = String(appRow.SAPMaterialDocument || "").trim();
                const year = String(appRow.SAPMaterialDocumentYear || "").trim();
                if (!document || !year) { return; }
                const key = `${year}|${document}`;
                const matches = appRowsBySapDocument.get(key) || [];
                matches.push(appRow);
                appRowsBySapDocument.set(key, matches);
            });
            const matchUnambiguousAppRow = (sapRow, source, caseId) => {
                let docMatches = (appRowsBySapDocument.get(documentKey(sapRow)) || []).filter(appRow =>
                    appRow.Source === source && normalizedMaterial(appRow.Material) === normalizedMaterial(sapRow.Material));
                if (source === "Case Consumption" && caseId && docMatches.length) {
                    const caseMatches = docMatches.filter(appRow =>
                        String(appRow.CaseId || "").trim().toLocaleUpperCase() === caseId.trim().toLocaleUpperCase());
                    if (!caseMatches.length) { return null; }
                    docMatches = caseMatches;
                }
                if (docMatches.length === 1) { return docMatches[0]; }
                let remaining = docMatches;
                const sapBatch = String(sapRow.Batch || "").trim().toLocaleUpperCase();
                if (sapBatch) {
                    const byBatch = remaining.filter(appRow => String(appRow.Batch || "").trim().toLocaleUpperCase() === sapBatch);
                    if (byBatch.length === 1) { return byBatch[0]; }
                    if (byBatch.length) { remaining = byBatch; }
                }
                const sapUnit = String(sapRow.EntryUnit || "").trim().toLocaleUpperCase();
                const sapQuantity = Number(sapRow.QuantityInBaseUnit);
                if (Number.isFinite(sapQuantity)) {
                    const byQuantity = remaining.filter(appRow => {
                        const appUnit = String(appRow.ConsumptionUnit || appRow.EntryUnit || "").trim().toLocaleUpperCase();
                        const appQuantity = Number(appRow.ConsumptionQuantity ?? appRow.Quantity);
                        return Number.isFinite(appQuantity)
                            && (!sapUnit || !appUnit || sapUnit === appUnit)
                            && Math.abs(appQuantity - sapQuantity) < 0.0005;
                    });
                    if (byQuantity.length === 1) { return byQuantity[0]; }
                    if (byQuantity.length) { remaining = byQuantity; }
                }
                if (remaining.length === 1) { return remaining[0]; }
                if (docMatches.length) { return null; }

                // Some legacy case rows have no stored SAP item reference. Only
                // use the case/material fallback when it identifies one row.
                if (source === "Case Consumption" && caseId) {
                    const caseMatches = appRows.filter(appRow => appRow.Source === source
                        && String(appRow.CaseId || "").trim() === caseId
                        && normalizedMaterial(appRow.Material) === normalizedMaterial(sapRow.Material)
                        && ["Posted", "Reversed"].includes(String(appRow.Status || ""))
                        && (!appRow.Batch || !sapBatch || String(appRow.Batch).trim().toLocaleUpperCase() === sapBatch));
                    if (caseMatches.length === 1) { return caseMatches[0]; }
                }
                return null;
            };

            const matchedIds = new Set();
            const rows = (sapRows || []).map(sapRow => {
                const source = sourceOf(sapRow);
                const headerContext = contextFromHeader(sapRow, source);
                const caseId = headerContext.CaseId || String(sapRow.CaseId || "");
                const key = sapItemKey(sapRow.MaterialDocument, sapRow.MaterialDocumentYear, sapRow.MaterialDocumentItem);
                const candidates = candidatesByKey.get(key) || [];
                const wasteAllocation = source === "NM Waste" ? wasteByKey.get(key) : null;
                const candidateMatches = candidates.filter(candidate =>
                    (!candidate.appRow.Material || !sapRow.Material
                        || normalizedMaterial(candidate.appRow.Material) === normalizedMaterial(sapRow.Material))
                    && (!candidate.appRow.Batch || !sapRow.Batch
                        || String(candidate.appRow.Batch).trim() === String(sapRow.Batch).trim()));
                const cancelled = isCancelled(sapRow.GoodsMovementIsCancelled);
                const expectedApplicationStatus = cancelled ? "Reversed" : "Posted";
                const appCandidate = candidateMatches.find(candidate => candidate.applicationStatus === expectedApplicationStatus)
                    || (candidateMatches.length === 1 ? candidateMatches[0] : null);
                const appRow = appCandidate?.appRow
                    || matchUnambiguousAppRow(sapRow, source, caseId)
                    || appById.get(String(wasteAllocation?.Request_ID || ""));
                const sharedTransactionByDocument = source === "Shared Nursing"
                    ? sharedTransactionsByDocument.get(documentKey(sapRow))
                    : null;
                const headerReference = source === "Shared Nursing"
                    ? /^AAML\s+SN\s+[^/\s]+\/[^\s-]+-([A-F0-9]{6})/i.exec(docText(sapRow))
                    : null;
                const sharedTransaction = sharedTransactionByDocument
                    || (headerReference && sharedTransactionsByIdPrefix.get(headerReference[1].toUpperCase()))
                    || null;
                if (appRow?.ID) { matchedIds.add(String(appRow.ID)); }
                const sapStatus = cancelled ? "Cancelled" : "Posted";
                const appBatchInformation = appRow?.Source === "Shared Nursing" ? sharedBatchInformation(appRow) : {};
                const message = appRow?.ErrorMessage || wasteAllocation?.Message || (cancelled
                    ? "Cancelled in S/4"
                    : source === "Shared Nursing" && sapStatus === "Posted"
                        ? this.getText("sharedPostedMessage") : "");
                return {
                    ...sapRow,
                    Source: source === "NM Waste" ? source : (appRow?.Source || source),
                    CaseId: appRow?.CaseId || caseId,
                    TransactionNo: appRow?.TransactionNo || sharedTransaction?.TransactionNo || "",
                    ApplicationRecordId: appRow?.ID || "",
                    SourceRecordId: appRow?.SourceRecordId || "",
                    ServiceDate: appRow?.ServiceDate || (source === "Shared Nursing" ? sapRow.PostingDate || "" : ""),
                    Hospital: appRow?.Hospital || headerContext.Hospital || "",
                    Modality: appRow?.Modality || headerContext.Modality || "",
                    Equipment: appRow?.Equipment || sapRow.Equipment || "",
                    ProcedureCode: appRow?.ProcedureCode || "",
                    RISMaterialCode: appRow?.RISMaterialCode || "",
                    RISQuantity: appRow?.RISQuantity,
                    RISEntryUnit: appRow?.RISEntryUnit || "",
                    MaterialClass: appRow?.MaterialClass || (source === "Shared Nursing" ? "NursingShared" : ""),
                    NuclearModel: appRow?.NuclearModel || "",
                    PostingCategory: appRow?.PostingCategory || (source === "NM Waste" ? "NMWaste" : ""),
                    ApplicationStatus: appCandidate?.applicationStatus || wasteAllocation?.Status || appRow?.Status || "",
                    SAPStatus: sapStatus,
                    Status: appCandidate?.applicationStatus || wasteAllocation?.Status || appRow?.Status || sapStatus,
                    ApplicationMessage: appRow?.ErrorMessage || wasteAllocation?.Message || "",
                    ErrorMessage: appRow?.ErrorMessage || wasteAllocation?.Message || (cancelled ? "Cancelled in S/4" : ""),
                    Message: message,
                    ActualMci: appRow?.ActualMci,
                    MaximumMciPerVial: appRow?.MaximumMciPerVial,
                    CalculatedVials: appRow?.CalculatedVials,
                    EstimatedWaste: appRow?.EstimatedWaste,
                    Batch: sapRow.Batch || appRow?.Batch || appBatchInformation.Batch || "",
                    BatchSource: appRow?.BatchSource || "",
                    BatchExpiryDetails: appRow?.BatchExpiryDetails || appBatchInformation.BatchExpiryDetails || "",
                    ConsumptionQuantity: appRow?.ConsumptionQuantity ?? sapRow.QuantityInBaseUnit,
                    ConsumptionUnit: appRow?.ConsumptionUnit || sapRow.EntryUnit || "",
                    CostCenter: appRow?.CostCenter || sapRow.CostCenter || "",
                    ProfitCenter: appRow?.ProfitCenter || sapRow.ProfitCenter || "",
                    UpdatedAt: appRow?.UpdatedAt || "",
                    UpdatedBy: appRow?.UpdatedBy || "",
                    DailyCloseId: appRow?.DailyCloseId || ""
                };
            });

            appRows.forEach(appRow => {
                if (matchedIds.has(String(appRow.ID || ""))) { return; }
                const status = String(appRow.Status || "Unknown");
                const sharedTransaction = appRow.Source === "Shared Nursing"
                    ? sharedTransactionsByNumber.get(String(appRow.TransactionNo || ""))
                    : null;
                const document = appRow.SAPMaterialDocument || "";
                const year = appRow.SAPMaterialDocumentYear || "";
                const item = appRow.SAPMaterialDocumentItem || "";
                const appBatchInformation = appRow.Source === "Shared Nursing" ? sharedBatchInformation(appRow) : {};
                const message = appRow.ErrorMessage || (appRow.Source === "Shared Nursing" && status === "Posted"
                    ? this.getText("sharedPostedMessage") : "");
                rows.push({
                    Source: appRow.Source,
                    CaseId: appRow.CaseId,
                    TransactionNo: appRow.TransactionNo,
                    ApplicationRecordId: appRow.ID,
                    SourceRecordId: appRow.SourceRecordId,
                    ServiceDate: appRow.ServiceDate,
                    PostingDate: appRow.SAPPostingDate || appRow.ServiceDate,
                    Hospital: appRow.Hospital,
                    Modality: appRow.Modality,
                    Equipment: appRow.Equipment || "",
                    ProcedureCode: appRow.ProcedureCode,
                    RISMaterialCode: appRow.RISMaterialCode,
                    RISQuantity: appRow.RISQuantity,
                    RISEntryUnit: appRow.RISEntryUnit,
                    Material: appRow.Material,
                    MaterialDescription: appRow.MaterialDescription,
                    ProductType: appRow.ProductType,
                    MaterialClass: appRow.MaterialClass,
                    NuclearModel: appRow.NuclearModel,
                    ActualMci: appRow.ActualMci,
                    MaximumMciPerVial: appRow.MaximumMciPerVial,
                    CalculatedVials: appRow.CalculatedVials,
                    EstimatedWaste: appRow.EstimatedWaste,
                    Batch: appRow.Batch || appBatchInformation.Batch || "",
                    BatchSource: appRow.BatchSource,
                    BatchExpiryDetails: appRow.BatchExpiryDetails || appBatchInformation.BatchExpiryDetails || "",
                    Plant: appRow.Plant,
                    StorageLocation: appRow.StorageLocation,
                    CostCenter: appRow.CostCenter,
                    ProfitCenter: appRow.ProfitCenter || "",
                    ConsumptionQuantity: appRow.ConsumptionQuantity,
                    ConsumptionUnit: appRow.ConsumptionUnit,
                    QuantityInBaseUnit: appRow.ConsumptionQuantity,
                    EntryUnit: appRow.ConsumptionUnit,
                    GoodsMovementType: sharedTransaction?.GoodsMovementType || "",
                    MaterialDocument: document,
                    MaterialDocumentYear: year,
                    MaterialDocumentItem: item,
                    SAPMaterialDocument: document,
                    SAPMaterialDocumentYear: year,
                    SAPMaterialDocumentItem: item,
                    ApplicationStatus: status,
                    SAPStatus: "",
                    Status: status,
                    PostingCategory: appRow.PostingCategory || "",
                    ErrorMessage: appRow.ErrorMessage || "",
                    Message: message,
                    UpdatedAt: appRow.UpdatedAt || "",
                    UpdatedBy: appRow.UpdatedBy || "",
                    DailyCloseId: appRow.DailyCloseId || ""
                });
            });
            return rows;
        },

        _buildWasteRows: function (reportData, sapRows) {
            const closes = reportData.dailyCloses || [];
            const allocations = reportData.waste || [];
            const appRows = (reportData.appRows || []).filter(row => row.Source === "Case Consumption");
            const nmWasteSapRows = (sapRows || []).filter(row => sourceOf(row) === "NM Waste");
            const closesById = new Map(closes.map(row => [String(row.ID || ""), row]));
            const appRowsById = new Map((reportData.appRows || []).map(row => [String(row.ID || ""), row]));
            const sapByKey = new Map(nmWasteSapRows.map(row => [sapItemKey(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem), row]));
            const output = [];
            const represented = new Set();
            const sameValue = (left, right) => !String(left || "").trim() || !String(right || "").trim()
                || String(left).trim() === String(right).trim();
            const closeFor = (serviceDate, document, year) => closes.find(close => document && year
                && String(close.SAPMaterialDocument || "") === String(document)
                && String(close.SAPMaterialDocumentYear || "") === String(year))
                || closes.filter(close => String(close.ServiceDate || "") === String(serviceDate || ""))
                    .sort((left, right) => Number(right.Version || 0) - Number(left.Version || 0))[0]
                || {};
            const normalized = value => String(value || "").trim().toLocaleUpperCase();
            const normalizedMaterial = value => normalized(value).replace(/^0+(?=\d)/, "");
            const caseFor = (caseId, material, batch, serviceDate) => {
                const wantedCase = normalized(caseId);
                const wantedMaterial = normalizedMaterial(material);
                const wantedBatch = normalized(batch);
                const wantedDate = String(serviceDate || "").slice(0, 10);
                if (!wantedCase) { return {}; }

                // Case ID + material is the stable link. Batch can differ when a
                // case line was split across FEFO batches, so prefer an exact batch
                // but keep the case details when only the batch differs.
                const candidates = appRows.filter(row => normalized(row.CaseId) === wantedCase
                    && (!wantedMaterial || !normalizedMaterial(row.Material) || normalizedMaterial(row.Material) === wantedMaterial));
                candidates.sort((left, right) => {
                    const score = row => (wantedMaterial && normalizedMaterial(row.Material) === wantedMaterial ? 8 : 0)
                        + (wantedBatch && normalized(row.Batch) === wantedBatch ? 4 : 0)
                        + (wantedDate && String(row.ServiceDate || "").slice(0, 10) === wantedDate ? 2 : 0)
                        + (row.NuclearModel ? 1 : 0);
                    return score(right) - score(left);
                });
                return candidates[0] || {};
            };
            const sapForAllocation = (allocation, close) => {
                const document = allocation.SAPMaterialDocument || close.SAPMaterialDocument || "";
                const year = allocation.SAPMaterialDocumentYear || close.SAPMaterialDocumentYear || "";
                const postingDate = close.SAPPostingDate || close.ServiceDate || "";
                const exactKey = sapItemKey(document, year, allocation.SAPMaterialDocumentItem);
                const exact = sapByKey.get(exactKey);
                if (exact && !represented.has(sapItemKey(exact.MaterialDocument, exact.MaterialDocumentYear, exact.MaterialDocumentItem))) {
                    return exact;
                }
                return nmWasteSapRows.find(row => {
                    const key = sapItemKey(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem);
                    const quantityMatches = !Number.isFinite(Number(allocation.WasteVials))
                        || !Number.isFinite(Number(row.QuantityInBaseUnit))
                        || Math.abs(Number(row.QuantityInBaseUnit) - Number(allocation.WasteVials)) < 0.0005;
                    return !represented.has(key)
                        && (!document || String(row.MaterialDocument || "") === String(document))
                        && (!year || String(row.MaterialDocumentYear || "") === String(year))
                        && (document || !postingDate || sameValue(row.PostingDate, postingDate))
                        && sameValue(row.CaseId, allocation.CaseId)
                        && sameValue(row.Material, allocation.Material)
                        && sameValue(row.Batch, allocation.Batch)
                        && quantityMatches;
                }) || {};
            };
            allocations.forEach(allocation => {
                const close = closesById.get(String(allocation.DailyClose_ID || "")) || {};
                const sap = sapForAllocation(allocation, close);
                const sapKey = sap.MaterialDocument
                    ? sapItemKey(sap.MaterialDocument, sap.MaterialDocumentYear, sap.MaterialDocumentItem)
                    : "||";
                if (sapKey !== "||") { represented.add(sapKey); }
                const caseRow = appRowsById.get(String(allocation.Request_ID || ""))
                    || caseFor(allocation.CaseId || sap.CaseId, allocation.Material || sap.Material, allocation.Batch || sap.Batch,
                        close.ServiceDate || sap.PostingDate);
                const relatedClose = close.ID ? close : closeFor(caseRow.ServiceDate || sap.PostingDate,
                    allocation.SAPMaterialDocument || sap.MaterialDocument,
                    allocation.SAPMaterialDocumentYear || sap.MaterialDocumentYear);
                const wasteVials = allocation.WasteVials ?? sap.QuantityInBaseUnit;
                const wasteMci = allocation.WasteMci ?? (Number.isFinite(Number(wasteVials))
                    && Number.isFinite(Number(caseRow.MaximumMciPerVial))
                    ? Number(wasteVials) * Number(caseRow.MaximumMciPerVial) : undefined);
                const primaryDocument = caseRow.SAPMaterialDocument
                    ? `${caseRow.SAPMaterialDocument}/${caseRow.SAPMaterialDocumentYear || ""}${caseRow.SAPMaterialDocumentItem ? `/${caseRow.SAPMaterialDocumentItem}` : ""}`
                    : "";
                output.push({
                    ...allocation,
                    ...sap,
                    Source: "NM Waste",
                    ServiceDate: relatedClose.ServiceDate || caseRow.ServiceDate || sap.PostingDate || "",
                    PostingDate: relatedClose.SAPPostingDate || relatedClose.ServiceDate || caseRow.SAPPostingDate || sap.PostingDate || "",
                    DailyCloseId: allocation.DailyClose_ID || relatedClose.ID || "",
                    DailyCloseVersion: relatedClose.Version || "",
                    DailyCloseStatus: relatedClose.Status || "",
                    DailyCloseMessage: relatedClose.ErrorMessage || "",
                    CaseId: allocation.CaseId || caseRow.CaseId || sap.CaseId || "",
                    Material: allocation.Material || sap.Material || caseRow.Material || "",
                    Batch: allocation.Batch || sap.Batch || caseRow.Batch || "",
                    MaterialClass: caseRow.MaterialClass || (allocation.NuclearModel === "LiquidDaily" ? "NuclearLiquid" : "NuclearPowder"),
                    BatchExpiryDetails: caseRow.BatchExpiryDetails || caseRow.BatchDetails || "",
                    Hospital: allocation.Hospital_Code || caseRow.Hospital || "",
                    Modality: allocation.Modality_Code || caseRow.Modality || "",
                    ActualMci: caseRow.ActualMci,
                    MaximumMciPerVial: caseRow.MaximumMciPerVial,
                    CalculatedVials: caseRow.CalculatedVials,
                    MaterialDescription: caseRow.MaterialDescription || sap.MaterialDescription || "",
                    EntryUnit: caseRow.ConsumptionUnit || "VIL",
                    QuantityInBaseUnit: wasteVials,
                    WasteVials: wasteVials,
                    WasteMci: Number.isFinite(Number(wasteMci)) ? wasteMci : undefined,
                    PrimaryDocumentReference: allocation.PrimaryDocumentReference || caseRow.PrimaryDocumentReference || primaryDocument,
                    SAPMaterialDocument: allocation.SAPMaterialDocument || sap.MaterialDocument || relatedClose.SAPMaterialDocument || "",
                    SAPMaterialDocumentYear: allocation.SAPMaterialDocumentYear || sap.MaterialDocumentYear || relatedClose.SAPMaterialDocumentYear || "",
                    SAPMaterialDocumentItem: allocation.SAPMaterialDocumentItem || sap.MaterialDocumentItem || "",
                    MaterialDocument: allocation.SAPMaterialDocument || sap.MaterialDocument || relatedClose.SAPMaterialDocument || "",
                    MaterialDocumentYear: allocation.SAPMaterialDocumentYear || sap.MaterialDocumentYear || relatedClose.SAPMaterialDocumentYear || "",
                    MaterialDocumentItem: allocation.SAPMaterialDocumentItem || sap.MaterialDocumentItem || "",
                    SAPStatus: sap.MaterialDocument ? (isCancelled(sap.GoodsMovementIsCancelled) ? "Cancelled" : "Posted") : (allocation.Status === "Posted" ? "Posted" : ""),
                    Status: allocation.Status || relatedClose.Status || (sap.MaterialDocument ? (isCancelled(sap.GoodsMovementIsCancelled) ? "Cancelled" : "Posted") : "Unknown"),
                    PostingCategory: "NMWaste",
                    Message: allocation.Message || relatedClose.ErrorMessage || ""
                });
            });
            closes.filter(close => !allocations.some(allocation => String(allocation.DailyClose_ID || "") === String(close.ID || "")))
                .forEach(close => output.push({
                    Source: "NM Waste", ServiceDate: close.ServiceDate, PostingDate: close.SAPPostingDate || close.ServiceDate,
                    DailyCloseId: close.ID, DailyCloseVersion: close.Version, DailyCloseStatus: close.Status,
                    DailyCloseMessage: close.ErrorMessage || "", SAPMaterialDocument: close.SAPMaterialDocument || "",
                    SAPMaterialDocumentYear: close.SAPMaterialDocumentYear || "", MaterialDocument: close.SAPMaterialDocument || "",
                    MaterialDocumentYear: close.SAPMaterialDocumentYear || "", Status: close.Status, PostingCategory: "NMWaste",
                    Message: close.ErrorMessage || ""
                }));
            nmWasteSapRows.forEach(row => {
                const key = sapItemKey(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem);
                if (represented.has(key)) { return; }
                const caseRow = caseFor(row.CaseId, row.Material, row.Batch, row.PostingDate);
                const close = closeFor(caseRow.ServiceDate || row.PostingDate, row.MaterialDocument, row.MaterialDocumentYear);
                const wasteVials = row.QuantityInBaseUnit;
                const wasteMci = Number.isFinite(Number(wasteVials)) && Number.isFinite(Number(caseRow.MaximumMciPerVial))
                    ? Number(wasteVials) * Number(caseRow.MaximumMciPerVial) : undefined;
                const primaryDocument = caseRow.SAPMaterialDocument
                    ? `${caseRow.SAPMaterialDocument}/${caseRow.SAPMaterialDocumentYear || ""}${caseRow.SAPMaterialDocumentItem ? `/${caseRow.SAPMaterialDocumentItem}` : ""}`
                    : "";
                output.push({
                    ...row,
                    Source: "NM Waste",
                    ServiceDate: caseRow.ServiceDate || close.ServiceDate || row.PostingDate,
                    NuclearModel: caseRow.NuclearModel || "",
                    ActualMci: caseRow.ActualMci,
                    MaximumMciPerVial: caseRow.MaximumMciPerVial,
                    CalculatedVials: caseRow.CalculatedVials,
                    ActualVials: undefined,
                    ReceivedOrOpenedVials: undefined,
                    WasteVials: wasteVials,
                    WasteMci: wasteMci,
                    AllocationShare: undefined,
                    BatchExpiryDetails: caseRow.BatchExpiryDetails || caseRow.BatchDetails || "",
                    DailyCloseId: close.ID || "",
                    DailyCloseVersion: close.Version || "",
                    DailyCloseStatus: close.Status || "",
                    PrimaryDocumentReference: caseRow.PrimaryDocumentReference || primaryDocument,
                    Status: isCancelled(row.GoodsMovementIsCancelled) ? "Cancelled" : "Posted",
                    SAPStatus: isCancelled(row.GoodsMovementIsCancelled) ? "Cancelled" : "Posted", PostingCategory: "NMWaste",
                    Message: caseRow.ID
                        ? "No waste allocation record is linked in the app; S/4 waste quantity and matched case details are shown. Daily batch totals and allocation share require a saved waste allocation."
                        : reportData.nuclearDetailsReadFailed
                            ? "Application case lookup failed; only values returned by S/4 are shown. See the warning above."
                            : "No matching application case or waste allocation is available; only values returned by S/4 are shown."
                });
            });
            return output;
        },

        _buildReversalRows: function (reportData, sapRows) {
            const appRowsById = new Map((reportData.appRows || []).map(row => [String(row.ID || ""), row]));
            const sharedItemsById = new Map((reportData.appRows || [])
                .filter(row => row.Source === "Shared Nursing")
                .map(row => [String(row.SourceRecordId || row.ID || ""), row]));
            const sharedCancellationsByItem = new Map();
            (reportData.sharedItemCancellations || []).forEach(cancellation => {
                const itemId = String(cancellation.SharedItem_ID || "");
                const entries = sharedCancellationsByItem.get(itemId) || [];
                entries.push(cancellation);
                sharedCancellationsByItem.set(itemId, entries);
            });
            sharedCancellationsByItem.forEach(entries => entries.sort((left, right) =>
                Number(left.PostingVersion || 0) - Number(right.PostingVersion || 0)));
            const closesById = new Map((reportData.dailyCloses || []).map(row => [String(row.ID || ""), row]));
            const documentCancellationKey = (document, year) => `${String(year || "").trim()}|${String(document || "").trim()}`;
            const documentCancellationsByKey = new Map((reportData.documentCancellations || []).map(cancellation => [
                documentCancellationKey(cancellation.OriginalDocument, cancellation.OriginalDocumentYear), cancellation
            ]));
            const notRecordedText = this.getText("reportReasonNotRecorded");
            const reasonNotRecorded = notRecordedText === "reportReasonNotRecorded" ? "Not recorded" : notRecordedText;
            const reasonForCancellation = cancellation => {
                const itemReason = String(cancellation.Reason || "").trim();
                if (itemReason) return itemReason;
                const headerCancellation = documentCancellationsByKey.get(documentCancellationKey(
                    cancellation.OriginalDocument, cancellation.OriginalDocumentYear
                ));
                return String(headerCancellation?.Reason || "").trim() || reasonNotRecorded;
            };
            const sapByOriginalItem = new Map((sapRows || []).map(row => [
                sapItemKey(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem), row
            ]));
            const sapPostingDate = (document, year) => (sapRows || []).find(row =>
                String(row.MaterialDocument || "") === String(document || "")
                && String(row.MaterialDocumentYear || "") === String(year || ""))?.PostingDate || "";
            const sapReversalDocumentKeys = new Set((sapRows || [])
                .filter(row => isCancelled(row.GoodsMovementIsCancelled) && row.ReversalDocument && row.ReversalDocumentYear)
                .map(row => documentCancellationKey(row.ReversalDocument, row.ReversalDocumentYear)));
            const sapRowsByHeaderMaterial = new Map();
            (sapRows || []).forEach(row => {
                const key = `${docText(row).toLocaleUpperCase()}|${normalizedMaterial(row.Material)}`;
                const entries = sapRowsByHeaderMaterial.get(key) || [];
                entries.push(row);
                sapRowsByHeaderMaterial.set(key, entries);
            });
            const sameText = (left, right) => String(left || "").trim().toLocaleUpperCase()
                === String(right || "").trim().toLocaleUpperCase();
            const sameRequiredText = (left, right) => Boolean(String(left || "").trim() && String(right || "").trim())
                && sameText(left, right);
            const sameSapQuantity = (left, right) => {
                if (left == null || right == null || String(left).trim() === "" || String(right).trim() === "") return false;
                const leftQuantity = Number(left);
                const rightQuantity = Number(right);
                return Number.isFinite(leftQuantity) && Number.isFinite(rightQuantity)
                    && Math.abs(Math.abs(leftQuantity) - Math.abs(rightQuantity)) < 0.0005;
            };
            const sapReplacementFor = (original, cancellation) => {
                // Old SAP cancellations may have no app audit row. Infer their
                // repost only when the SAP header correlation text and item
                // attributes identify exactly one later, active document.
                const headerText = docText(original);
                const source = sourceOf(original);
                const originalDocument = String(original.MaterialDocument || cancellation.OriginalDocument || "").trim();
                const originalYear = String(original.MaterialDocumentYear || cancellation.OriginalDocumentYear || "").trim();
                const reversalDocument = String(cancellation.ReversalDocument || original.ReversalDocument || "").trim();
                const reversalYear = String(cancellation.ReversalDocumentYear || original.ReversalDocumentYear || "").trim();
                const cutoffDate = String(cancellation.ReversalDate || original.ReversalPostingDate
                    || original.PostingDate || cancellation.OriginalPostingDate || "").slice(0, 10);
                const cutoffDocument = reversalDocument || originalDocument;
                const cutoffYear = reversalYear || originalYear;
                const originalKey = documentCancellationKey(originalDocument, originalYear);
                if (!headerText.startsWith("AAML SN ") || source !== "Shared Nursing"
                    || !originalDocument || !originalYear || !cutoffDate) return "";

                const candidatesByDocument = new Map();
                const candidateRows = sapRowsByHeaderMaterial.get(
                    `${headerText.toLocaleUpperCase()}|${normalizedMaterial(original.Material)}`
                ) || [];
                candidateRows.forEach(candidate => {
                    const candidateDocument = String(candidate.MaterialDocument || "").trim();
                    const candidateYear = String(candidate.MaterialDocumentYear || "").trim();
                    const candidateDate = String(candidate.PostingDate || "").slice(0, 10);
                    const candidateKey = documentCancellationKey(candidateDocument, candidateYear);
                    if (!candidateDocument || !candidateYear || !candidateDate
                        || candidateKey === originalKey
                        || sapReversalDocumentKeys.has(candidateKey)
                        || isCancelled(candidate.GoodsMovementIsCancelled)
                        || candidateDate < cutoffDate
                        || !sameText(docText(candidate), headerText)
                        || !sameRequiredText(candidate.Material, original.Material)
                        || !sameRequiredText(candidate.Plant, original.Plant)
                        || !sameRequiredText(candidate.StorageLocation, original.StorageLocation)
                        || !sameRequiredText(candidate.GoodsMovementType, original.GoodsMovementType)
                        || !sameRequiredText(candidate.EntryUnit, original.EntryUnit)
                        || !sameText(candidate.Batch, original.Batch)
                        || !sameSapQuantity(candidate.QuantityInBaseUnit, original.QuantityInBaseUnit)) return;
                    if (original.CostCenter && candidate.CostCenter && !sameText(candidate.CostCenter, original.CostCenter)) return;
                    if (original.ProfitCenter && candidate.ProfitCenter && !sameText(candidate.ProfitCenter, original.ProfitCenter)) return;

                    // SAP documents posted on the same date are ordered by
                    // document number. This prevents the original or reversal
                    // from being mistaken for a replacement.
                    if (candidateDate === cutoffDate && candidateYear === cutoffYear) {
                        const candidateNumber = Number(candidateDocument);
                        const cutoffNumber = Number(cutoffDocument);
                        if (!Number.isFinite(candidateNumber) || !Number.isFinite(cutoffNumber)
                            || candidateNumber <= cutoffNumber) return;
                    }
                    candidatesByDocument.set(candidateKey, candidate);
                });

                if (candidatesByDocument.size !== 1) return "";
                const [key] = candidatesByDocument.keys();
                const [year, document] = key.split("|");
                return `${document}/${year}`;
            };
            const history = reportData.history || [];
            const postedHistoryByRequest = new Map();
            history.filter(entry => entry.Status === "Posted").forEach(entry => {
                const requestId = String(entry.Request_ID || "");
                const entries = postedHistoryByRequest.get(requestId) || [];
                entries.push(entry);
                postedHistoryByRequest.set(requestId, entries);
            });
            postedHistoryByRequest.forEach(entries => entries.sort((left, right) =>
                Number(left.PostingVersion || 0) - Number(right.PostingVersion || 0)));
            const replacementFor = (requestId, postingVersion, originalDocument, originalYear) => {
                const nextPosting = (postedHistoryByRequest.get(String(requestId || "")) || [])
                    .find(candidate => Number(candidate.PostingVersion || 0) > Number(postingVersion || 0)
                        && candidate.OriginalDocument && candidate.OriginalDocumentYear);
                if (nextPosting) return `${nextPosting.OriginalDocument}/${nextPosting.OriginalDocumentYear}`;

                // Older or partially migrated history may not contain the newer
                // posting yet. The current request row is still authoritative if
                // it is Posted on a different SAP document than the cancelled one.
                const current = appRowsById.get(String(requestId || "")) || {};
                const currentDocument = String(current.SAPMaterialDocument || "").trim();
                const currentYear = String(current.SAPMaterialDocumentYear || "").trim();
                const originalKey = `${String(originalYear || "").trim()}|${String(originalDocument || "").trim()}`;
                const currentKey = `${currentYear}|${currentDocument}`;
                return String(current.Status || "").toLowerCase() === "posted"
                    && currentDocument && currentYear && currentKey !== originalKey
                    ? `${currentDocument}/${currentYear}` : "";
            };
            const replacementForSharedItem = cancellation => {
                const sharedItemId = String(cancellation.SharedItem_ID || "");
                const postingVersion = Number(cancellation.PostingVersion || 0);
                const originalKey = `${String(cancellation.OriginalDocumentYear || "").trim()}|${String(cancellation.OriginalDocument || "").trim()}`;
                const nextCancelledVersion = (sharedCancellationsByItem.get(sharedItemId) || [])
                    .find(candidate => Number(candidate.PostingVersion || 0) > postingVersion
                        && candidate.OriginalDocument && candidate.OriginalDocumentYear);
                if (nextCancelledVersion) {
                    return `${nextCancelledVersion.OriginalDocument}/${nextCancelledVersion.OriginalDocumentYear}`;
                }

                const current = sharedItemsById.get(sharedItemId) || {};
                const currentDocument = String(current.SAPMaterialDocument || "").trim();
                const currentYear = String(current.SAPMaterialDocumentYear || "").trim();
                return String(cancellation.Status || "").toLowerCase() === "cancelled"
                    && String(current.Status || "").toLowerCase() === "posted"
                    && currentDocument && currentYear && `${currentYear}|${currentDocument}` !== originalKey
                    ? `${currentDocument}/${currentYear}` : "";
            };
            const output = [];
            const keys = new Set();
            const add = row => {
                const key = [row.Source, row.CaseId, row.TransactionNo, row.OriginalDocumentYear, row.OriginalDocument,
                    row.OriginalDocumentItem, row.ReversalDocumentYear, row.ReversalDocument, row.ReversalDocumentItem, row.Status].join("|");
                if (keys.has(key)) { return; }
                keys.add(key);
                output.push(row);
            };
            (reportData.itemCancellations || []).forEach(cancellation => {
                const app = appRowsById.get(String(cancellation.Request_ID || "")) || {};
                const originalSap = sapByOriginalItem.get(sapItemKey(
                    cancellation.OriginalDocument, cancellation.OriginalDocumentYear, cancellation.OriginalDocumentItem
                )) || {};
                add({
                    ...cancellation, Source: app.Source || "Case Consumption", CaseId: app.CaseId || originalSap.CaseId || "",
                    Material: app.Material || originalSap.Material || "",
                    MaterialDescription: app.MaterialDescription || originalSap.MaterialDescription || "",
                    OriginalPostingDate: cancellation.OriginalPostingDate || originalSap.PostingDate || "",
                    ReversalDate: cancellation.ReversalPostingDate || originalSap.ReversalPostingDate || "",
                    OriginalDocument: cancellation.OriginalDocument,
                    OriginalDocumentYear: cancellation.OriginalDocumentYear, OriginalDocumentItem: cancellation.OriginalDocumentItem,
                    ReversalDocument: cancellation.ReversalDocument || originalSap.ReversalDocument || "",
                    ReversalDocumentYear: cancellation.ReversalDocumentYear || originalSap.ReversalDocumentYear || "",
                    ReversalDocumentItem: cancellation.ReversalDocumentItem || originalSap.ReversalDocumentItem || "",
                    Reason: reasonForCancellation(cancellation),
                    User: cancellation.modifiedBy || cancellation.createdBy || "",
                    Status: cancellation.Status === "Cancelled" ? "Reversed" : cancellation.Status,
                    ReplacementPosting: replacementFor(cancellation.Request_ID, cancellation.PostingVersion,
                        cancellation.OriginalDocument, cancellation.OriginalDocumentYear)
                        || sapReplacementFor(originalSap, cancellation),
                    Message: cancellation.Message || ""
                });
            });
            (reportData.sharedItemCancellations || []).forEach(cancellation => {
                const originalSap = sapByOriginalItem.get(sapItemKey(
                    cancellation.OriginalDocument, cancellation.OriginalDocumentYear, cancellation.OriginalDocumentItem
                )) || {};
                add({
                    ...cancellation,
                    Source: "Shared Nursing",
                    CaseId: "",
                    TransactionNo: cancellation.TransactionNo || "",
                    Material: cancellation.Material || originalSap.Material || "",
                    MaterialDescription: originalSap.MaterialDescription || "",
                    OriginalPostingDate: cancellation.OriginalPostingDate || originalSap.PostingDate || "",
                    ReversalDate: cancellation.ReversalPostingDate || originalSap.ReversalPostingDate || "",
                    OriginalDocument: cancellation.OriginalDocument,
                    OriginalDocumentYear: cancellation.OriginalDocumentYear,
                    OriginalDocumentItem: cancellation.OriginalDocumentItem,
                    ReversalDocument: cancellation.ReversalDocument || originalSap.ReversalDocument || "",
                    ReversalDocumentYear: cancellation.ReversalDocumentYear || originalSap.ReversalDocumentYear || "",
                    ReversalDocumentItem: cancellation.ReversalDocumentItem || originalSap.ReversalDocumentItem || "",
                    Reason: reasonForCancellation(cancellation),
                    User: cancellation.modifiedBy || cancellation.createdBy || "",
                    Status: cancellation.Status === "Cancelled" ? "Reversed" : cancellation.Status,
                    ReplacementPosting: replacementForSharedItem(cancellation)
                        || sapReplacementFor(originalSap, cancellation),
                    Message: cancellation.Message || ""
                });
            });
            const itemKeys = new Set((reportData.itemCancellations || []).map(row => `${row.Request_ID}|${row.PostingVersion}|${row.OriginalDocumentYear}|${row.OriginalDocument}`));
            history.filter(entry => entry.Status === "Reversed").forEach(entry => {
                const historyKey = `${entry.Request_ID}|${entry.PostingVersion}|${entry.OriginalDocumentYear}|${entry.OriginalDocument}`;
                if (itemKeys.has(historyKey)) { return; }
                const app = appRowsById.get(String(entry.Request_ID || "")) || {};
                add({
                    Source: app.Source || "Case Consumption", CaseId: app.CaseId || "", Material: app.Material || "",
                    MaterialDescription: app.MaterialDescription || "", OriginalDocument: entry.OriginalDocument,
                    OriginalDocumentYear: entry.OriginalDocumentYear, OriginalDocumentItem: entry.OriginalDocumentItems || entry.OriginalDocumentItem,
                    OriginalPostingDate: entry.OriginalPostingDate, ReversalDocument: entry.ReversalDocument,
                    ReversalDocumentYear: entry.ReversalDocumentYear,
                    ReversalDate: entry.ReversalPostingDate || sapPostingDate(entry.ReversalDocument, entry.ReversalDocumentYear),
                    Status: entry.Status, User: entry.modifiedBy || entry.createdBy || "",
                    Reason: reasonForCancellation(entry),
                    ReplacementPosting: replacementFor(entry.Request_ID, entry.PostingVersion,
                        entry.OriginalDocument, entry.OriginalDocumentYear),
                    Message: ""
                });
            });
            (reportData.reversals || []).forEach(reversal => {
                if (reversal.Scope !== "Waste") { return; }
                const close = closesById.get(String(reversal.DailyClose_ID || "")) || {};
                add({
                    ...reversal, Source: "NM Waste", CaseId: "", ServiceDate: close.ServiceDate || "",
                    OriginalPostingDate: close.SAPPostingDate || close.ServiceDate || "",
                    ReversalDate: sapPostingDate(reversal.ReversalDocument, reversal.ReversalDocumentYear), User: reversal.createdBy || "",
                    ReplacementPosting: reversal.ReplacementPosting || "", Status: "Reversed", Message: ""
                });
            });
            (reportData.documentCancellations || []).filter(cancellation => cancellation.Status !== "Cancelled").forEach(cancellation => add({
                Source: cancellation.Scope === "Waste" ? "NM Waste" : "Case Consumption", CaseId: "", OriginalDocument: cancellation.OriginalDocument,
                OriginalDocumentYear: cancellation.OriginalDocumentYear, OriginalPostingDate: cancellation.OriginalPostingDate,
                ReversalDocument: cancellation.ReversalDocument, ReversalDocumentYear: cancellation.ReversalDocumentYear,
                ReversalDate: cancellation.ReversalPostingDate, Status: cancellation.Status, User: cancellation.modifiedBy || cancellation.createdBy || "",
                Reason: reasonForCancellation(cancellation),
                ReplacementPosting: "", Message: cancellation.Message || ""
            }));
            const appCancelledItems = new Set([...(reportData.itemCancellations || []), ...(reportData.sharedItemCancellations || [])].map(row =>
                sapItemKey(row.OriginalDocument, row.OriginalDocumentYear, row.OriginalDocumentItem)));
            (sapRows || []).filter(row => isCancelled(row.GoodsMovementIsCancelled)
                && !appCancelledItems.has(sapItemKey(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem)))
                .forEach(row => {
                const reversalDocument = row.ReversalDocument || "";
                const reversalYear = row.ReversalDocumentYear || "";
                const reversalItem = row.ReversalDocumentItem || "";
                add({
                    Source: sourceOf(row), CaseId: row.CaseId || contextFromHeader(row, sourceOf(row)).CaseId || "", Material: row.Material,
                    MaterialDescription: row.MaterialDescription, OriginalDocument: row.MaterialDocument,
                    OriginalDocumentYear: row.MaterialDocumentYear, OriginalDocumentItem: row.MaterialDocumentItem,
                    OriginalPostingDate: row.PostingDate, ReversalDate: row.ReversalPostingDate || "",
                    ReversalDocument: reversalDocument, ReversalDocumentYear: reversalYear,
                    ReversalDocumentItem: reversalItem, Status: "Cancelled in S/4", User: row.ReversalCreatedByUser || "",
                    Reason: reasonNotRecorded, ReplacementPosting: sapReplacementFor(row, {
                        OriginalDocument: row.MaterialDocument,
                        OriginalDocumentYear: row.MaterialDocumentYear,
                        OriginalPostingDate: row.PostingDate,
                        ReversalDocument: reversalDocument,
                        ReversalDocumentYear: reversalYear,
                        ReversalDate: row.ReversalPostingDate
                    }),
                    Message: reversalDocument
                        ? `S/4 reversal document ${reversalDocument}/${reversalYear}${reversalItem ? `/${reversalItem}` : ""} linked; no application cancellation record was found.`
                        : "S/4 marks this item as cancelled; no linked application cancellation record was found."
                });
            });
            return output;
        },

        _applyReportFilters: function (refreshScope) {
            const vm = this.getView().getModel("sapReport");
            const value = id => {
                const control = this.byId(id);
                const selected = control?.getSelectedKey ? control.getSelectedKey() : control?.getValue();
                return String(selected || "").trim().toLocaleLowerCase();
            };
            const hospital = value("sapHospital");
            const modality = value("sapModality");
            const material = value("sapMaterial");
            const status = value("sapStatus");
            const sapDocument = value("sapDocument");
            const fromDate = this.byId("sapDateFrom").getValue().trim();
            const toDate = this.byId("sapDateTo").getValue().trim();
            const sourceRows = vm.getProperty("/SourceItems") || [];
            const matches = row => {
                const date = String(row.ServiceDate || row.OriginalPostingDate || row.PostingDate || "").slice(0, 10);
                const doc = `${row.MaterialDocument || row.SAPMaterialDocument || row.OriginalDocument || ""} ${row.MaterialDocumentYear || row.SAPMaterialDocumentYear || row.OriginalDocumentYear || ""} ${row.MaterialDocumentItem || row.SAPMaterialDocumentItem || row.OriginalDocumentItem || ""} ${row.ReversalDocument || ""} ${formatter.sapDoc(row.MaterialDocument || row.SAPMaterialDocument || row.OriginalDocument, row.MaterialDocumentYear || row.SAPMaterialDocumentYear || row.OriginalDocumentYear, row.MaterialDocumentItem || row.SAPMaterialDocumentItem || row.OriginalDocumentItem)}`.toLocaleLowerCase();
                const searchableStatus = `${row.Status || ""} ${row.ApplicationStatus || ""} ${row.SAPStatus || ""}`.toLocaleLowerCase();
                return (!fromDate || !date || date >= fromDate)
                    && (!toDate || !date || date <= toDate)
                    && (hospital === "__all__" || !hospital || String(row.Hospital || "").toLocaleLowerCase().includes(hospital))
                    && (modality === "__all__" || !modality || String(row.Modality || "").toLocaleLowerCase().includes(modality))
                    && (!material || String(row.Material || "").toLocaleLowerCase().includes(material))
                    && (status === "__all__" || !status || searchableStatus.includes(status))
                    && (!sapDocument || doc.includes(sapDocument));
            };
            const rows = sourceRows.filter(matches);
            const caseConsumptionRows = rows.filter(row => row.Source === "Case Consumption");
            const sharedNursingRows = rows.filter(row => row.Source === "Shared Nursing");
            const selectedConsumptionSource = vm.getProperty("/consumptionSourceTab");

            const documentsByKey = new Map();
            rows.filter(row => row.MaterialDocument && row.MaterialDocumentYear).forEach(row => {
                const key = documentKey(row);
                if (!documentsByKey.has(key)) {
                    documentsByKey.set(key, {
                        MaterialDocumentYear: row.MaterialDocumentYear,
                        MaterialDocument: row.MaterialDocument,
                        PostingDate: row.PostingDate,
                        DocumentDate: row.DocumentDate,
                        CreationDate: row.CreationDate,
                        CreatedByUser: row.CreatedByUser,
                        MaterialDocumentHeaderText: row.MaterialDocumentHeaderText,
                        _items: new Map(),
                        _materials: new Set(),
                        _scanTypes: new Map(),
                        _sources: new Set()
                    });
                }
                const document = documentsByKey.get(key);
                if (row.Source) { document._sources.add(row.Source); }
                const itemId = normalizedItem(row.MaterialDocumentItem);
                if (itemId) {
                    document._items.set(itemId, Boolean(document._items.get(itemId) || row.SAPStatus === "Cancelled" || isCancelled(row.GoodsMovementIsCancelled)));
                    const scanType = String(row.ScanType || "").trim();
                    const description = String(row.ScanTypeDescription || "").trim();
                    if (scanType && (description || !document._scanTypes.has(scanType))) {
                        document._scanTypes.set(scanType, description);
                    }
                }
                document._materials.add(row.Material);
            });
            const documents = [...documentsByKey.values()].map(document => {
                const itemCount = document._items.size;
                const cancelledCount = [...document._items.values()].filter(Boolean).length;
                const outcome = !itemCount ? "Application reference"
                    : cancelledCount === itemCount ? "Cancelled" : (cancelledCount ? "Partially Cancelled" : "Posted");
                return {
                    ...document,
                    ItemCount: itemCount,
                    Materials: [...document._materials].filter(Boolean).join(", "),
                    ScanTypes: [...document._scanTypes].map(([code, description]) =>
                        formatter.scanType(code, { [code]: description })).join(", ") || "—",
                    Status: outcome,
                    Outcome: outcome,
                    SAPMaterialDocument: document.MaterialDocument,
                    SAPMaterialDocumentYear: document.MaterialDocumentYear,
                    Sources: [...document._sources]
                };
            }).sort((a, b) => String(b.PostingDate || "").localeCompare(String(a.PostingDate || "")));
            const documentCaseRows = documents.filter(document => document.Sources.includes("Case Consumption"));
            const documentSharedRows = documents.filter(document => document.Sources.includes("Shared Nursing"));
            const selectedDocumentSource = vm.getProperty("/documentSourceTab");
            const waitingErrors = rows.filter(row => row.ApplicationRecordId && isWaitingOrError(row.ApplicationStatus));
            const waitingSharedErrors = waitingErrors.filter(row => row.Source === "Shared Nursing");
            const waitingCaseErrors = waitingErrors.filter(row => row.Source === "Case Consumption");
            const wasteRows = (vm.getProperty("/WasteSourceRows") || []).filter(matches);
            const reversalRows = (vm.getProperty("/ReversalSourceRows") || []).filter(matches);
            const reversalCaseRows = reversalRows.filter(row => row.Source === "Case Consumption");
            const reversalSharedRows = reversalRows.filter(row => row.Source === "Shared Nursing");
            const selectedReversalSource = vm.getProperty("/reversalSourceTab");

            const updateCase = !refreshScope || refreshScope === "case";
            const updateShared = !refreshScope || refreshScope === "shared";
            vm.setProperty("/Items", rows);
            vm.setProperty("/AllConsumption", rows);
            if (updateCase) {
                vm.setProperty("/ConsumptionCaseRows", caseConsumptionRows);
                vm.setProperty("/ConsumptionCaseCount", String(caseConsumptionRows.length));
                if (selectedConsumptionSource === "case") vm.setProperty("/ConsumptionSourceRows", caseConsumptionRows);
                vm.setProperty("/DocumentsCaseRows", documentCaseRows);
                vm.setProperty("/DocumentsCaseCount", String(documentCaseRows.length));
                if (selectedDocumentSource === "case") vm.setProperty("/DocumentsSourceRows", documentCaseRows);
                vm.setProperty("/WaitingCaseErrors", waitingCaseErrors);
                vm.setProperty("/WaitingCaseErrorsCount", String(waitingCaseErrors.length));
                vm.setProperty("/ReversalCaseCount", String(reversalCaseRows.length));
                if (selectedReversalSource === "case") vm.setProperty("/Reversals", reversalCaseRows);
            }
            if (updateShared) {
                vm.setProperty("/ConsumptionSharedRows", sharedNursingRows);
                vm.setProperty("/ConsumptionSharedCount", String(sharedNursingRows.length));
                if (selectedConsumptionSource === "shared") vm.setProperty("/ConsumptionSourceRows", sharedNursingRows);
                vm.setProperty("/DocumentsSharedRows", documentSharedRows);
                vm.setProperty("/DocumentsSharedCount", String(documentSharedRows.length));
                if (selectedDocumentSource === "shared") vm.setProperty("/DocumentsSourceRows", documentSharedRows);
                vm.setProperty("/WaitingSharedErrors", waitingSharedErrors);
                vm.setProperty("/WaitingSharedErrorsCount", String(waitingSharedErrors.length));
                vm.setProperty("/ReversalSharedCount", String(reversalSharedRows.length));
                if (selectedReversalSource === "shared") vm.setProperty("/Reversals", reversalSharedRows);
                vm.setProperty("/SharedNursing", sharedNursingRows);
            }
            if (!refreshScope) {
                vm.setProperty("/ConsumptionSourceRows", selectedConsumptionSource === "case" ? caseConsumptionRows
                    : selectedConsumptionSource === "shared" ? sharedNursingRows : []);
                vm.setProperty("/Documents", documents);
                vm.setProperty("/DocumentsSourceRows", selectedDocumentSource === "case" ? documentCaseRows
                    : selectedDocumentSource === "shared" ? documentSharedRows : []);
                vm.setProperty("/WaitingSharedErrors", waitingSharedErrors);
                vm.setProperty("/WaitingCaseErrors", waitingCaseErrors);
                vm.setProperty("/WaitingSharedErrorsCount", String(waitingSharedErrors.length));
                vm.setProperty("/WaitingCaseErrorsCount", String(waitingCaseErrors.length));
                vm.setProperty("/ReversalCaseCount", String(reversalCaseRows.length));
                vm.setProperty("/ReversalSharedCount", String(reversalSharedRows.length));
                vm.setProperty("/NMWaste", wasteRows);
                vm.setProperty("/Reversals", selectedReversalSource === "case" ? reversalCaseRows
                    : selectedReversalSource === "shared" ? reversalSharedRows : []);
                vm.setProperty("/SharedNursing", rows.filter(row => row.Source === "Shared Nursing"));
            }
            vm.setProperty("/count", rows.length);
            return rows;
        },

        onRefresh: function () {
            return this.onSearchSap();
        },

        onShowReversalReason: function (event) {
            const context = event.getSource().getBindingContext("sapReport");
            const row = context && context.getObject();
            if (!row) { return; }

            let dialog;
            dialog = new Dialog({
                title: this.getText("reportCancellationDetailsTitle"),
                contentWidth: "34rem",
                stretch: Device.system.phone,
                verticalScrolling: true,
                content: [new Text({
                    text: row.Reason || this.getText("reportReasonNotRecorded"),
                    wrapping: true,
                    renderWhitespace: true,
                    width: "100%"
                }).addStyleClass("aamlReasonDetailsText")],
                endButton: new Button({
                    text: this.getText("closeDetails"),
                    press: () => dialog.close()
                }),
                afterClose: () => dialog.destroy()
            });
            dialog.addStyleClass("aamlReasonDetailsDialog");
            dialog.open();
        },

        onExport: async function () {
            const rows = this.getView().getModel("sapReport").getProperty("/ConsumptionSourceRows") || [];
            const headers = [
                "Source", "Case ID", "Transaction", "Service Date", "Posting Date", "Hospital", "Modality", "Equipment", "Procedure Code", "RIS Material", "RIS Quantity", "RIS Unit", "Material", "Description",
                "Material Class", "SAP Product Type", "Nuclear Model", "Actual mCi", "mCi per Vial", "Calculated Vials", "Estimated Waste", "Quantity", "Unit",
                "Plant", "Storage Location", "Movement Type", "Batch", "Batch Source / SLED", "Cost Center", "Profit Center",
                "Application Status", "SAP Status", "SAP Document", "Created By in SAP", "Created Date in SAP", "Message", "Header Text"
            ];
            const data = rows.map(row => ({
                "Source": row.Source,
                "Case ID": row.CaseId,
                "Transaction": row.TransactionNo,
                "Service Date": row.ServiceDate,
                "Posting Date": row.PostingDate,
                "Hospital": row.Hospital,
                "Modality": row.Modality,
                "Equipment": row.Equipment,
                "Procedure Code": row.ProcedureCode,
                "RIS Material": row.RISMaterialCode,
                "RIS Quantity": row.RISQuantity,
                "RIS Unit": row.RISEntryUnit,
                "Material": row.Material,
                "Description": row.MaterialDescription,
                "Material Class": row.MaterialClass,
                "SAP Product Type": row.ProductType,
                "Nuclear Model": row.NuclearModel,
                "Actual mCi": row.ActualMci,
                "mCi per Vial": row.MaximumMciPerVial,
                "Calculated Vials": row.CalculatedVials,
                "Estimated Waste": formatter.waste(row.MaterialClass, row.EstimatedWaste),
                "Quantity": row.QuantityInBaseUnit,
                "Unit": row.EntryUnit,
                "Plant": row.Plant,
                "Storage Location": row.StorageLocation,
                "Movement Type": row.GoodsMovementType,
                "Batch": row.Batch,
                "Batch Source / SLED": row.BatchExpiryDetails || row.BatchSource,
                "Cost Center": row.CostCenter,
                "Profit Center": row.ProfitCenter,
                "Application Status": row.ApplicationStatus,
                "SAP Status": row.SAPStatus,
                "SAP Document": formatter.sapDoc(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem),
                "Created By in SAP": row.CreatedByUser,
                "Created Date in SAP": row.CreationDate,
                "Message": row.Message,
                "Header Text": row.MaterialDocumentHeaderText
            }));
            return this._exportRows(data, headers, "All Consumption", "AAML_Material_Consumption");
        },

        onExportSap: async function () {
            const rows = this.getView().getModel("sapReport").getProperty("/Items") || [];
            const headers = [
                "Posting Date", "SAP Document", "Material", "Description", "Product Type", "Plant", "Storage Location",
                "Movement Type", "Batch", "Quantity", "Unit", "Cost Center", "Profit Center", "Header Text", "Cancelled"
            ];
            const data = rows.map(row => ({
                "Posting Date": row.PostingDate,
                "SAP Document": formatter.sapDoc(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem),
                "Material": row.Material,
                "Description": row.MaterialDescription,
                "Product Type": row.ProductType,
                "Plant": row.Plant,
                "Storage Location": row.StorageLocation,
                "Movement Type": row.GoodsMovementType,
                "Batch": row.Batch,
                "Quantity": row.QuantityInBaseUnit,
                "Unit": row.EntryUnit,
                "Cost Center": row.CostCenter,
                "Profit Center": row.ProfitCenter,
                "Header Text": row.MaterialDocumentHeaderText,
                "Cancelled": isCancelled(row.GoodsMovementIsCancelled) ? "Yes" : "No"
            }));
            return this._exportRows(data, headers, "S4 Documents", "AAML_S4_Material_Documents");
        },

        _exportRows: async function (data, headers, sheetName, filePrefix) {
            try {
                const xlsx = await this._loadXLSX();
                if (!data.length) { MessageToast.show(this.getText("exportNoData")); return; }
                const matrix = [headers, ...data.map(row => headers.map(header => row[header] == null ? "" : row[header]))];
                const workbook = xlsx.utils.book_new();
                xlsx.utils.book_append_sheet(workbook, xlsx.utils.aoa_to_sheet(matrix), sheetName);
                xlsx.writeFile(workbook, `${filePrefix}_${toIsoDate(new Date())}.xlsx`);
                MessageToast.show(this.getText("reportExportDone", [data.length]));
            } catch (e) { this.showError(e); }
        },

        _loadXLSX: function () {
            if (window.XLSX) { return Promise.resolve(window.XLSX); }
            if (!this._xlsxPromise) {
                this._xlsxPromise = new Promise((resolve, reject) => {
                    const script = document.createElement("script");
                    script.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
                    script.onload = () => {
                        if (window.XLSX) { resolve(window.XLSX); }
                        else { this._xlsxPromise = null; reject(new Error("Excel support could not be loaded.")); }
                    };
                    script.onerror = () => {
                        this._xlsxPromise = null;
                        reject(new Error("Excel support could not be loaded. Check the network connection and try again."));
                    };
                    document.head.appendChild(script);
                });
            }
            return this._xlsxPromise;
        }
    });
});
