sap.ui.define([
    "aaml/material/controller/BaseController",
    "aaml/material/model/formatter",
    "sap/ui/model/json/JSONModel",
    "sap/m/MessageBox",
    "sap/m/MessageToast"
], function (BaseController, formatter, JSONModel, MessageBox, MessageToast) {
    "use strict";

    const toIsoDate = date => {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const day = String(date.getDate()).padStart(2, "0");
        return `${year}-${month}-${day}`;
    };

    const isIsoDate = value => {
        const date = String(value || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { return false; }
        const parsed = new Date(`${date}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
    };

    const isCancelled = value => value === true || value === "true" || value === "X" || value === "x" || value === 1 || value === "1";
    const documentKey = row => `${row.MaterialDocumentYear || ""}|${row.MaterialDocument || ""}`;
    const docText = row => String(row.MaterialDocumentHeaderText || "").trim();

    function sourceOf(row) {
        const text = docText(row).toUpperCase();
        if (text.startsWith("AAML SN ")) { return "Shared Nursing"; }
        if (String(row.ProductType || "").trim().toUpperCase() === "Z008") { return "Shared Nursing"; }
        if (text.startsWith("AAML NM WASTE")) { return "NM Waste"; }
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
            const today = new Date();
            const fromDate = toIsoDate(new Date(today.getFullYear(), today.getMonth(), 1));
            const toDate = toIsoDate(today);
            this.getView().setModel(new JSONModel({
                Items: [],
                AllConsumption: [],
                Documents: [],
                WaitingErrors: [],
                NMWaste: [],
                Reversals: [],
                SharedNursing: [],
                HospitalOptions: [],
                ModalityOptions: [],
                StatusOptions: [],
                selectedTab: "history",
                historyTitle: `${this.getText("tabHistory")} (0)`,
                count: 0,
                busy: false,
                fromDate,
                toDate
            }), "sapReport");
            this.byId("sapDateFrom").setValue(fromDate);
            this.byId("sapDateTo").setValue(toDate);
            Promise.resolve().then(() => this.onSearchSap());
        },

        onSearchSap: async function () {
            const fromDate = this.byId("sapDateFrom").getValue().trim();
            const toDate = this.byId("sapDateTo").getValue().trim();
            if (!isIsoDate(fromDate) || !isIsoDate(toDate) || fromDate > toDate) {
                MessageBox.error(this.getText("sapSearchDatesRequired"));
                return;
            }

            const vm = this.getView().getModel("sapReport");
            vm.setProperty("/busy", true);
            try {
                const result = await this.callFunction("readSapMaterialDocumentItems", {
                    fromDate,
                    toDate,
                    plant: "",
                    material: this.byId("sapMaterial").getValue().trim(),
                    movementType: ""
                });
                const sapRows = Array.isArray(result) ? result : (result && (result.value || result.Items)) || [];
                let mappingRows = [];
                let mappingLoadFailed = false;
                try {
                    const mappingResult = await this.callFunction("readSapHospitalModalityOptions", {});
                    mappingRows = Array.isArray(mappingResult) ? mappingResult : (mappingResult && mappingResult.value) || [];
                } catch (mappingError) {
                    // Keep the S/4 material-document report usable when the separate
                    // Hospital/Modality mapping service is unavailable.
                    mappingLoadFailed = true;
                    console.warn("Could not load Hospital/Modality options from S/4", mappingError);
                    const detail = String(mappingError?.responseText || mappingError?.message || mappingError || "Unknown error").slice(0, 1200);
                    MessageBox.warning(`Could not load Hospital/Modality options from S/4.\n\n${detail}`);
                }
                const rows = sapRows.map(row => {
                    const cancelled = isCancelled(row.GoodsMovementIsCancelled);
                    const source = sourceOf(row);
                    const headerContext = contextFromHeader(row, source);
                    return {
                        ...row,
                        Source: source,
                        CaseId: headerContext.CaseId || String(row.CaseId || ""),
                        Hospital: headerContext.Hospital || "",
                        Modality: headerContext.Modality || "",
                        ServiceDate: row.PostingDate || "",
                        MaterialClass: row.ProductType || "",
                        ConsumptionQuantity: row.QuantityInBaseUnit,
                        ConsumptionUnit: row.EntryUnit || "",
                        SAPMaterialDocument: row.MaterialDocument,
                        SAPMaterialDocumentYear: row.MaterialDocumentYear,
                        SAPMaterialDocumentItem: row.MaterialDocumentItem,
                        Status: cancelled ? "Cancelled" : "Posted",
                        ErrorMessage: cancelled ? "Cancelled in S/4" : "",
                        Message: cancelled ? "Cancelled in S/4" : ""
                    };
                });
                rows.sort((a, b) => String(b.PostingDate || "").localeCompare(String(a.PostingDate || ""))
                    || documentKey(b).localeCompare(documentKey(a))
                    || Number(a.MaterialDocumentItem || 0) - Number(b.MaterialDocumentItem || 0));

                vm.setProperty("/SourceItems", rows);
                const makeOptions = values => [{ key: "", text: this.getText("filterAll") }, ...[...new Set(values.map(value => String(value || "").trim()).filter(Boolean))]
                    .sort((a, b) => a.localeCompare(b))
                    .map(value => ({ key: value, text: value }))];
                const hospitals = mappingLoadFailed ? rows.map(row => row.Hospital) : mappingRows.map(row => row.Hospital);
                const modalities = mappingLoadFailed ? rows.map(row => row.Modality) : mappingRows.map(row => row.Modality);
                // The document-derived values are a fallback only if the S/4
                // mapping call failed; normally the filter options are period independent.
                vm.setProperty("/HospitalOptions", makeOptions(hospitals));
                vm.setProperty("/ModalityOptions", makeOptions(modalities));
                if (!mappingLoadFailed && !mappingRows.length) {
                    MessageToast.show("The S/4 mapping service returned no Hospital/Modality values.");
                }
                vm.setProperty("/StatusOptions", makeOptions(rows.map(row => row.Status)));
                vm.setProperty("/fromDate", fromDate);
                vm.setProperty("/toDate", toDate);
                const filteredRows = this._applyReportFilters();
                if (!filteredRows.length) { MessageToast.show(this.getText("sapNoResults")); }
            } catch (e) {
                ["/SourceItems", "/Items", "/AllConsumption", "/Documents", "/WaitingErrors", "/NMWaste", "/Reversals", "/SharedNursing"].forEach(path => vm.setProperty(path, []));
                ["/HospitalOptions", "/ModalityOptions", "/StatusOptions"].forEach(path => vm.setProperty(path, [{ key: "", text: this.getText("filterAll") }]));
                vm.setProperty("/count", 0);
                this.showError(e);
            } finally {
                vm.setProperty("/busy", false);
            }
        },

        onClearFilters: function () {
            const today = new Date();
            this.byId("sapDateFrom").setValue(toIsoDate(new Date(today.getFullYear(), today.getMonth(), 1)));
            this.byId("sapDateTo").setValue(toIsoDate(today));
            this.byId("sapMaterial").setValue("");
            ["sapHospital", "sapModality", "sapStatus"].forEach(id => this.byId(id).setSelectedKey(""));
            ["sapCaseId", "sapDocument"].forEach(id => this.byId(id).setValue(""));
            return this.onSearchSap();
        },

        onTabSelect: function (event) {
            this.getView().getModel("sapReport").setProperty("/selectedTab", event.getParameter("key"));
        },

        _applyReportFilters: function () {
            const vm = this.getView().getModel("sapReport");
            const value = id => {
                const control = this.byId(id);
                const selected = control?.getSelectedKey ? control.getSelectedKey() : control?.getValue();
                return String(selected || "").trim().toLocaleLowerCase();
            };
            const hospital = value("sapHospital");
            const modality = value("sapModality");
            const caseId = value("sapCaseId");
            const material = value("sapMaterial");
            const status = value("sapStatus");
            const sapDocument = value("sapDocument");
            const fromDate = this.byId("sapDateFrom").getValue().trim();
            const toDate = this.byId("sapDateTo").getValue().trim();
            const sourceRows = vm.getProperty("/SourceItems") || [];
            const rows = sourceRows.filter(row => {
                const doc = `${row.MaterialDocument || ""} ${row.MaterialDocumentYear || ""} ${row.MaterialDocumentItem || ""} ${formatter.sapDoc(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem)}`.toLocaleLowerCase();
                return (!fromDate || String(row.PostingDate || "") >= fromDate)
                    && (!toDate || String(row.PostingDate || "") <= toDate)
                    && (!hospital || String(row.Hospital || "").toLocaleLowerCase().includes(hospital))
                    && (!modality || String(row.Modality || "").toLocaleLowerCase().includes(modality))
                    && (!caseId || String(row.CaseId || "").toLocaleLowerCase().includes(caseId))
                    && (!material || String(row.Material || "").toLocaleLowerCase().includes(material))
                    && (!status || String(row.Status || "").toLocaleLowerCase().includes(status))
                    && (!sapDocument || doc.includes(sapDocument));
            });

            const documentsByKey = new Map();
            rows.forEach(row => {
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
                        _itemCount: 0,
                        _cancelledCount: 0,
                        _materials: new Set()
                    });
                }
                const document = documentsByKey.get(key);
                document._itemCount++;
                document._materials.add(row.Material);
                if (isCancelled(row.GoodsMovementIsCancelled)) { document._cancelledCount++; }
            });
            const documents = [...documentsByKey.values()].map(document => {
                const itemCount = document._itemCount;
                const cancelledCount = document._cancelledCount;
                const outcome = cancelledCount === itemCount ? "Cancelled" : (cancelledCount ? "Partially Cancelled" : "Posted");
                return {
                    ...document,
                    ItemCount: itemCount,
                    Materials: [...document._materials].filter(Boolean).join(", "),
                    Status: outcome,
                    Outcome: outcome,
                    SAPMaterialDocument: document.MaterialDocument,
                    SAPMaterialDocumentYear: document.MaterialDocumentYear
                };
            }).sort((a, b) => String(b.PostingDate || "").localeCompare(String(a.PostingDate || "")));
            const cancelledRows = rows.filter(row => isCancelled(row.GoodsMovementIsCancelled));

            vm.setProperty("/Items", rows);
            vm.setProperty("/AllConsumption", rows);
            vm.setProperty("/Documents", documents);
            // The standard material-document API exposes SAP records, not
            // failed requests that never created a material document.
            vm.setProperty("/WaitingErrors", cancelledRows);
            vm.setProperty("/NMWaste", rows.filter(row => row.Source === "NM Waste"));
            vm.setProperty("/Reversals", cancelledRows);
            vm.setProperty("/SharedNursing", rows.filter(row => row.Source === "Shared Nursing"));
            vm.setProperty("/count", rows.length);
            vm.setProperty("/historyTitle", `${this.getText("tabHistory")} (${rows.length})`);
            return rows;
        },

        onRefresh: function () {
            return this.onSearchSap();
        },

        onExport: async function () {
            const rows = this.getView().getModel("sapReport").getProperty("/AllConsumption") || [];
            const headers = [
                "Source", "Case ID", "Posting Date", "Hospital", "Modality", "Material", "Description", "Product Type",
                "Quantity", "Unit", "Plant", "Storage Location", "Movement Type", "Batch", "Cost Center", "Profit Center",
                "Status", "SAP Document", "Header Text"
            ];
            const data = rows.map(row => ({
                "Source": row.Source,
                "Case ID": row.CaseId,
                "Posting Date": row.PostingDate,
                "Hospital": row.Hospital,
                "Modality": row.Modality,
                "Material": row.Material,
                "Description": row.MaterialDescription,
                "Product Type": row.ProductType,
                "Quantity": row.QuantityInBaseUnit,
                "Unit": row.EntryUnit,
                "Plant": row.Plant,
                "Storage Location": row.StorageLocation,
                "Movement Type": row.GoodsMovementType,
                "Batch": row.Batch,
                "Cost Center": row.CostCenter,
                "Profit Center": row.ProfitCenter,
                "Status": row.Status,
                "SAP Document": formatter.sapDoc(row.MaterialDocument, row.MaterialDocumentYear, row.MaterialDocumentItem),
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
