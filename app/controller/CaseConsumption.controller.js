sap.ui.define([
    "aaml/material/controller/BaseController", "aaml/material/model/formatter", "aaml/material/model/models",
    "sap/ui/model/Filter", "sap/ui/model/FilterOperator", "sap/m/MessageBox", "sap/m/MessageToast",
    "sap/m/Dialog", "sap/m/Text", "sap/m/Label", "sap/m/TextArea", "sap/m/Button"
], function (BaseController, formatter, models, Filter, FO, MessageBox, MessageToast,
    Dialog, Text, Label, TextArea, Button) {
    "use strict";

    return BaseController.extend("aaml.material.controller.CaseConsumption", {
        formatter: formatter,

        onInit: function () {
            this.getView().setModel(models.createCaseModel(), "view");

            // الجدول بيبدأ من غير binding؛ بنحتفظ بتعريفه عشان الـ route يربطه بالفترة المختارة كل مرة.
            const table = this.byId("caseTable");
            this._itemsInfo = table.getBindingInfo("items");
            this._itemsInfo.templateShareable = true; // عشان الـ template ما يتمسحش لما نفك الـ binding
            table.unbindItems();

            this._loadCodeLists();
            this._syncSelection();
            this.getOwnerComponent().getRouter().getRoute("caseConsumption").attachPatternMatched(this._onMatched, this);
        },

        _loadCodeLists: async function () {
            try {
                const model = this.getODataModel();
                const [hospitalContexts, modalityContexts] = await Promise.all([
                    model.bindList("/Hospitals").requestContexts(0, 500),
                    model.bindList("/Modalities").requestContexts(0, 500)
                ]);
                const options = contexts => contexts.map(context => context.getObject())
                    .sort((a, b) => Number(a.SortOrder || 0) - Number(b.SortOrder || 0))
                    .map(row => {
                        return { key: row.Code, text: `${row.Code} - ${row.Description}` };
                    });
                const vm = this.getView().getModel("view");
                vm.setProperty("/Hospitals", options(hospitalContexts));
                vm.setProperty("/Modalities", options(modalityContexts));
            } catch (e) { this.showError(e); }
        },

        /* =========================================================
         * Route: case/session/{id}  (id = معاملة من سجل المعاملات)
         * ========================================================= */

        _onMatched: async function (oEvent) {
            const id = oEvent.getParameter("arguments").id;
            const router = this.getOwnerComponent().getRouter();
            const goBack = () => router.navTo("caseSessions", {}, true);
            if (!/^[0-9a-fA-F-]{36}$/.test(id)) { return goBack(); }

            let session;
            const model = this.getODataModel();
            try {
                session = await model.bindContext(`/CaseSessions(${id})`,
                    null, { $select: "ID,SessionNo,DateFrom,DateTo" }).requestObject();
            } catch (e) {
                // Some CAP/OData deployments do not resolve the projected entity
                // reliably by key. The transaction list is backed by this same
                // entity, so retry through a filtered collection read before
                // sending the user back to the list.
                console.warn("Could not read the selected transaction by key; retrying through the transaction list.", e);
            }
            if (!session || !session.DateFrom || !session.DateTo) {
                const binding = model.bindList("/CaseSessions", null, [], [new Filter("ID", FO.EQ, id)], {
                    $select: "ID,SessionNo,DateFrom,DateTo"
                });
                try {
                    const contexts = await binding.requestContexts(0, 1);
                    session = contexts.length ? contexts[0].getObject() : null;
                } catch (e) {
                    console.error("Could not load the selected transaction from the transaction list.", e);
                } finally {
                    binding.destroy();
                }
            }
            if (!session || !session.DateFrom || !session.DateTo) {
                MessageBox.error("Could not open this transaction. Refresh the transaction list and try again.");
                return goBack();
            }

            this._from = session.DateFrom;
            this._to = session.DateTo;
            this.getView().getModel("view").setProperty("/periodText",
                this.getText("periodText", [session.SessionNo, session.DateFrom, session.DateTo]));

            // كل دخول للصفحة = فلاتر فاضية وداتا جديدة للفترة (بنفك الـ binding ونربطه تاني عشان يتحمّل من الأول)
            this._resetFilterFields();
            this._clearSelection();
            this.byId("caseTable").unbindItems();
            this._applyFilters();
            // Imported and edited cases are calculated when they are saved, and
            // posting recalculates selected cases before sending them to SAP.
            // Avoid repeating every stock/batch lookup on each visit to a period.
            // Backfill SAP item references in the background so it doesn't hold
            // the case table behind a page-wide busy overlay.
            const routeVersion = this._caseRouteVersion = (this._caseRouteVersion || 0) + 1;
            const dateFrom = this._from;
            const dateTo = this._to;
            this.callAction("refreshSapDocumentItemsForPeriod", { dateFrom, dateTo })
                .then(results => {
                    this.notifyMaterialReportChanged("case");
                    if (routeVersion === this._caseRouteVersion && results && results.length) {
                        const tableBinding = this.byId("caseTable").getBinding("items");
                        if (tableBinding) { tableBinding.refresh(); }
                    }
                })
                .catch(e => console.warn("Could not refresh SAP material-document item numbers for the active period:", e));
        },

        /** زرار Back (فوق على اليمين) والسهم اللي في كارت الفلاتر: الرجوع لسجل المعاملات (الأرقام بتتحدّث بعد أي Post). */
        onBack: function (oEvent) {
            // بنشيل الـ focus/active من الزرار عشان شكله يرجع طبيعي لما نرجع للصفحة دي تاني
            const src = oEvent && oEvent.getSource && oEvent.getSource();
            const dom = src && src.getDomRef && src.getDomRef();
            if (dom && dom.blur) { dom.blur(); }
            const inner = dom && dom.querySelector(".sapMBtnInner");
            if (inner && inner.blur) { inner.blur(); }
            this.getOwnerComponent().getRouter().navTo("caseSessions");
        },

        onShowQuantityDetails: function (oEvent) {
            const row = oEvent.getSource().getBindingContext()?.getObject() || {};
            const details = row.ReconciliationText || [
                `Case: ${row.CaseId || '—'} · Material: ${row.Material || '—'}`,
                `Actual mCi: ${row.ActualMci ?? '—'} · Maximum mCi/Vial: ${row.MaximumMciPerVial ?? '—'}`,
                `Posting quantity: ${row.PostingQuantity ?? '—'} ${row.PostingUnit || ''}`,
                `Batch: ${row.Batch || '—'}`,
                'Detailed allocations are unavailable. Check that the CAP service is running the matching version.'
            ].join('\n');
            const dialog = new Dialog({
                title: "Quantity details",
                contentWidth: "38rem",
                content: details.split("\n").map(line => new Text({
                    text: line, wrapping: true
                }).addStyleClass("sapUiTinyMarginBeginEnd sapUiTinyMarginTop")),
                endButton: new Button({ text: "Close", press: () => dialog.close() }),
                afterClose: () => dialog.destroy()
            });
            this.getView().addDependent(dialog);
            dialog.open();
        },

        onShowCasePostingHistory: async function (oEvent) {
            const context = oEvent.getSource().getBindingContext();
            const row = context ? context.getObject() : {};
            const label = `Case ${row.CaseId || "—"} · Material ${row.Material || "—"}`;
            const history = await this.openPostingHistory(oEvent, row, label);
            if (!history) return;

            const cycles = history.getProperty("/Cycles");
            const references = cycles.filter(cycle => cycle.OriginalDocument && cycle.OriginalDocumentYear)
                .map(cycle => ({ document: cycle.OriginalDocument, year: cycle.OriginalDocumentYear }));
            if (!references.length) return;

            try {
                const result = await this.callFunction("readSapCaseDocumentScanTypes", {
                    documentReferences: JSON.stringify(references)
                }, "$direct");
                const sapItems = Array.isArray(result) ? result : result?.value || [];
                const itemNumber = value => String(value || "").trim().replace(/^0+(?=\d)/, "");
                const view = this.getView().getModel("view");
                const descriptions = new Map(Object.entries(view.getProperty("/ScanTypeDescriptions") || {}));

                cycles.forEach((cycle, index) => {
                    const itemNumbers = new Set(cycle.OriginalDocumentItems.map(itemNumber).filter(Boolean));
                    const matched = sapItems.filter(item => item.MaterialDocument === cycle.OriginalDocument
                        && item.MaterialDocumentYear === cycle.OriginalDocumentYear
                        && (!row.Material || item.Material === row.Material)
                        && (!item.CaseId || item.CaseId === row.CaseId)
                        && (itemNumbers.size ? itemNumbers.has(itemNumber(item.MaterialDocumentItem))
                            : item.CaseId && item.CaseId === row.CaseId));
                    const scanTypes = matched.filter(item => item.ScanType).map(item => {
                        const code = item.ScanType.trim();
                        const description = String(item.ScanTypeDescription || "").trim();
                        if (code && description) descriptions.set(code, description);
                        const text = formatter.scanType(code, description ? { [code]: description } : {});
                        return matched.length > 1 ? `Item ${itemNumber(item.MaterialDocumentItem)}: ${text}` : text;
                    });
                    if (scanTypes.length) history.setProperty(`/Cycles/${index}/ScanType`, scanTypes.join(" · "));
                });
                view.setProperty("/ScanTypeDescriptions", Object.fromEntries(descriptions));
            } catch (error) {
                console.warn("Could not read Scan Type for SAP posting history.", error);
            }
        },

        /* =========================================================
         * Filters
         * ========================================================= */

        _bindItems: function (filters) {
            const i = this._itemsInfo;
            const table = this.byId("caseTable");
            const parameters = { ...(i.parameters || {}) };
            // PostingHistory is a navigation property in the database model.
            // The UI renders its scalar display fields, so it must never be
            // sent as a member of the OData $select list.
            if (typeof parameters.$select === "string") {
                parameters.$select = parameters.$select.split(",")
                    .map(property => property.trim())
                    .filter(property => property && property !== "PostingHistory")
                    .join(",");
            }
            table.bindItems({
                path: i.path, parameters: parameters, sorter: i.sorter,
                template: i.template, templateShareable: true, filters: filters
            });
            const binding = table.getBinding("items");
            if (binding) { binding.attachDataReceived(this._onCaseDataReceived, this); }
        },

        /** Show OData read failures instead of silently presenting the empty-state message. */
        _onCaseDataReceived: function (oEvent) {
            const error = oEvent.getParameter("error");
            if (error) { this.showError(error); }
        },

        /** تغيير اختيار الفلاتر: يحدّث حالة زرار Clear (الفلتر نفسه بيتطبق بـ Go). */
        onFilterInput: function () { this._updateCanClearFilters(); },

        /** Clear يتفعّل لو أي فلتر فيه قيمة. */
        _updateCanClearFilters: function () {
            const has = !!this.byId("fHospital").getSelectedKey()
                || !!this.byId("fModality").getSelectedKey()
                || !!(this.byId("fMaterial").getValue() || "").trim()
                || !!this.byId("fStatus").getSelectedKey();
            this.getView().getModel("view").setProperty("/canClearFilters", has);
        },

        /** Go / Enter: بيطبّق الفلاتر على Cases الفترة المختارة. */
        onSearch: function () {
            // الاختيار القديم ممكن يبقى لصفوف اتشالت من الجدول، فبنصفّره عشان الـ Post ما يبعتش صفوف مش ظاهرة
            this._clearSelection();
            this._applyFilters();
        },

        /** Clear بتاع كارت الفلاتر: بيمسح الفلاتر الأربعة ويرجّع كل Cases الفترة، وبيشيل الـ focus من الزرار. */
        onClearFilters: function (oEvent) {
            this._resetFilterFields();
            this._clearSelection();
            this._applyFilters();
            const dom = oEvent.getSource().getDomRef();
            if (dom && dom.blur) { dom.blur(); }
            const inner = dom && dom.querySelector(".sapMBtnInner");
            if (inner && inner.blur) { inner.blur(); }
        },

        _resetFilterFields: function () {
            this.byId("fHospital").setSelectedKey("");
            this.byId("fModality").setSelectedKey("");
            this.byId("fMaterial").setValue("");
            this.byId("fStatus").setSelectedKey("");
            this._updateCanClearFilters();
        },

        /** الفترة (إجبارية) + باقي الفلاتر (اختيارية) مع بعض بـ AND. */
        _applyFilters: function () {
            const filters = [new Filter("ServiceDate", FO.BT, this._from, this._to)];

            const hospital = this.byId("fHospital").getSelectedKey();
            if (hospital) { filters.push(new Filter("Hospital", FO.EQ, hospital)); }
            const modality = this.byId("fModality").getSelectedKey();
            if (modality) { filters.push(new Filter("Modality", FO.EQ, modality)); }
            const material = (this.byId("fMaterial").getValue() || "").trim();
            if (material) {
                // كود الخامة أو الوصف يحتوي على النص المكتوب
                filters.push(new Filter({
                    filters: [new Filter("Material", FO.Contains, material), new Filter("MaterialDescription", FO.Contains, material)],
                    and: false
                }));
            }
            const status = this.byId("fStatus").getSelectedKey();
            if (status) { filters.push(new Filter("Status", FO.EQ, status)); }

            // Recreate the OData V4 binding so the active period and filters are
            // sent together in a fresh request. This also avoids stale results
            // after a cancellation/recalculation changed the underlying rows.
            const table = this.byId("caseTable");
            table.unbindItems();
            this._bindItems(filters);
        },

        onTogglePostingBlock: async function (event) {
            const row = event.getSource().getBindingContext().getObject();
            const unblock = row.Status === "PostingBlocked";
            const vm = this.getView().getModel("view");
            vm.setProperty("/busy", true);
            try {
                const result = await this.callAction(unblock ? "unblockCasePosting" : "blockCasePosting", { ID: row.ID });
                this.notifyMaterialReportChanged("case", { recordIds: [row.ID], refreshSap: false });
                this._clearSelection();
                this.byId("caseTable").getBinding("items").refresh();
                MessageToast.show(unblock ? this.getText("postingUnblocked", [result.Status]) : this.getText("postingBlocked"));
            } catch (error) { this.showError(error); }
            finally { vm.setProperty("/busy", false); this._syncSelection(); }
        },

        onRetryWastePosting: async function (event) {
            const row = event.getSource().getBindingContext().getObject();
            if (!formatter.canRetryCaseWaste(row.Status, row.MaterialClass, row.WasteStatus,
                row.SAPMaterialDocument, row.SAPMaterialDocumentYear)) {
                return MessageToast.show(this.getText("wasteRetryUnavailable"));
            }
            const vm = this.getView().getModel("view");
            if (vm.getProperty("/busy")) { return; }
            vm.setProperty("/busy", true);
            try {
                const result = await this.callAction("executeDailyClose", { serviceDate: row.ServiceDate,
                    material: row.Material, plant: row.Plant, storageLocation: row.StorageLocation });
                this.notifyMaterialReportChanged("case", { recordIds: [row.ID] });
                this.byId("caseTable").getBinding("items").refresh();
                const message = [result.Status, result.SAPMaterialDocument, result.Message].filter(Boolean).join(" · ");
                (["Posted", "NoWaste"].includes(result.Status) ? MessageBox.success : MessageBox.warning)(message);
            } catch (error) { this.showError(error); }
            finally { vm.setProperty("/busy", false); this._syncSelection(); }
        },

        onRefresh: function () {
            this._clearSelection();
            const binding = this.byId("caseTable").getBinding("items");
            if (binding) { binding.refresh(); }
        },

        /** Refresh allocation for every unposted case in the active transaction period. */
        onRecalculate: function () { return this._recalculatePeriodRows(true); },

        _recalculatePeriodRows: async function (notify) {
            const vm = this.getView().getModel("view");
            vm.setProperty("/busy", true);
            let binding;
            try {
                binding = this.getODataModel().bindList("/CaseConsumption", undefined, undefined,
                    [new Filter("ServiceDate", FO.BT, this._from, this._to)]);
                const contexts = await binding.requestContexts(0, 5000);
                const ids = contexts.map(context => context.getProperty("ID")).filter(Boolean);
                if (ids.length) {
                    // Keep each SAP-heavy recalculation request below the OData
                    // gateway timeout. Recalculation is idempotent, so completed
                    // chunks are safe if a later chunk needs to be retried.
                    const chunkSize = 8;
                    for (let offset = 0; offset < ids.length; offset += chunkSize) {
                        await this.callAction("calculateNuclear", { ids: ids.slice(offset, offset + chunkSize) });
                    }
                    this.notifyMaterialReportChanged("case", { recordIds: ids, refreshSap: false });
                }
                // Rebind after recalculation and wait for the first page so the
                // user sees the rows immediately when opening a session.
                this._clearSelection();
                this._applyFilters();
                const tableBinding = this.byId("caseTable").getBinding("items");
                if (tableBinding) { await tableBinding.requestContexts(0, 50); }
                if (notify) { MessageToast.show(this.getText("recalculateComplete", [ids.length])); }
            } catch (e) {
                this.showError(e);
            } finally {
                if (binding) { binding.destroy(); }
                vm.setProperty("/busy", false);
            }
        },

        /** Table title shows the total, e.g. "Cases (24)". وبنزامن عداد الاختيار لأن التحديث ممكن يغيّر الصفوف. */
        onTableUpdated: function (oEvent) {
            const total = oEvent.getParameter("total");
            this.byId("caseTableTitle").setText(`${this.getText("caseListTitle")} (${total != null ? total : 0})`);
            this._syncSelection();
            setTimeout(() => this._syncHeaderCheckbox(), 0);
        },

        /* =========================================================
         * Selection
         * ========================================================= */

        /**
         * Select Ready rows for posting or Posted rows for item-level cancellation.
         * Select All continues to select only Ready cases.
         */
        onSelectionChange: function (oEvent) {
            const table = this.byId("caseTable");
            const isReady = item => item.getBindingContext().getProperty("Status") === "Ready";
            const isSelectable = item => ["Ready", "Posted"].includes(item.getBindingContext().getProperty("Status"));

            if (oEvent.getParameter("selectAll")) {
                if (this._hadSelection) {
                    // كان في تحديد قبل الضغطة: المقصود "إلغاء الكل"
                    table.removeSelections(true);
                } else {
                    const items = table.getItems();
                    items.forEach(item => item.setSelected(isReady(item)));
                    if (items.some(item => !isReady(item))) {
                        MessageToast.show(this.getText("onlyReadyRows"));
                    }
                }
            } else {
                // Manual selection supports Ready or Posted rows, but never a mix.
                const rejected = oEvent.getParameter("listItems").filter(item =>
                    item.getSelected() && !isSelectable(item));
                const selected = table.getSelectedItems().filter(isSelectable);
                const selectedStatuses = new Set(selected.map(item => item.getBindingContext().getProperty("Status")));
                if (selectedStatuses.size > 1) {
                    rejected.push(...oEvent.getParameter("listItems").filter(item => item.getSelected()));
                    MessageToast.show(this.getText("selectSameStatusRows"));
                }
                [...new Set(rejected)].forEach(item => item.setSelected(false));
                if (rejected.length && selectedStatuses.size <= 1) { MessageToast.show(this.getText("onlyReadyOrPostedRows")); }
            }

            this._syncSelection();
            setTimeout(() => this._syncHeaderCheckbox(), 0);
        },

        /** بيحدّث عداد الصفوف المختارة والنص اللي في فوتر الكارت (وبيفعّل/يعطّل زرار Post من view>/selectedCount). */
        _syncSelection: function () {
            const table = this.byId("caseTable");
            const contexts = table ? table.getSelectedContexts() : [];
            const n = contexts.length;
            const statuses = new Set(contexts.map(context => context.getProperty("Status")));
            this._hadSelection = n > 0; // حالة التحديد قبل الضغطة الجاية على Select All
            const vm = this.getView().getModel("view");
            vm.setProperty("/selectedCount", n);
            vm.setProperty("/selectedText", n ? this.getText("selectedCount", [n]) : this.getText("selectHint"));
            vm.setProperty("/canPostSelected", n > 0 && statuses.size === 1 && statuses.has("Ready") && !vm.getProperty("/busy"));
            vm.setProperty("/canCancelSelected", n > 0 && statuses.size === 1 && statuses.has("Posted") && !vm.getProperty("/busy"));
        },

        /** checkbox الهيدر متعلّم لما كل الـ Ready متحددة، وفاضي غير كده. */
        _syncHeaderCheckbox: function () {
            const table = this.byId("caseTable");
            if (!table) { return; }
            const ready = table.getItems().filter(i => {
                const ctx = i.getBindingContext();
                return ctx && ctx.getProperty("Status") === "Ready";
            });
            const all = ready.length > 0 && ready.every(i => i.getSelected());

            // الطريقة الأولى: الـ API الداخلي بتاع UI5
            const cb = table._getSelectAllCheckbox && table._getSelectAllCheckbox();
            if (cb) {
                cb.setSelected(all);
                return;
            }
            // احتياطي: ندوّر على الـ checkbox في الـ DOM
            const $cb = table.$().find("thead .sapMCb");
            if ($cb.length && $cb.control(0)) { $cb.control(0).setSelected(all); }
        },

        _clearSelection: function () {
            this.byId("caseTable").removeSelections(true);
            this._syncSelection();
            setTimeout(() => this._syncHeaderCheckbox(), 0);
        },

        /* =========================================================
         * Posting
         * ========================================================= */

        /** تأكيد قبل الترحيل (بيتبعت لـ SAP فمينفعش يتعمل بضغطة غلط). */
        onPost: function () {
            const ctxs = this.byId("caseTable").getSelectedContexts();
            if (!ctxs.length) { return MessageToast.show(this.getText("nothingSelected")); }

            MessageBox.confirm(this.getText("confirmPost", [ctxs.length]), {
                title: this.getText("confirmPostTitle"),
                actions: [MessageBox.Action.OK, MessageBox.Action.CANCEL],
                emphasizedAction: MessageBox.Action.OK,
                onClose: action => { if (action === MessageBox.Action.OK) { this._post(ctxs); } }
            });
        },

        /** Confirm before cancelling the SAP items linked to selected cases. */
        onCancelSelectedCases: function () {
            if (this._cancelDialogOpen || this._cancellingCases) { return; }
            const contexts = this.byId("caseTable").getSelectedContexts();
            if (!contexts.length) { return MessageToast.show(this.getText("nothingSelectedForCancel")); }
            this._cancelDialogOpen = true;
            const reasonInput = new TextArea({ rows: 3, growing: true, maxLength: 255, width: "100%",
                placeholder: this.getText("cancelReasonPlaceholder") });
            const confirmButton = new Button({ text: this.getText("cancelSelectedCasesAction"), type: "Emphasized",
                press: () => {
                    if (this._cancellingCases) { return; }
                    confirmButton.setEnabled(false);
                    const reason = reasonInput.getValue().trim();
                    dialog.close();
                    this._cancelCases(contexts, reason);
                } });
            const dialog = new Dialog({
                title: this.getText("cancelSelectedCasesTitle"),
                type: "Message",
                content: [
                    new Text({ text: this.getText("confirmCancelCases", [contexts.length]) }),
                    new Label({ text: this.getText("cancelReasonPrompt"), labelFor: reasonInput }),
                    reasonInput
                ],
                beginButton: confirmButton,
                endButton: new Button({ text: this.getText("cancel"), press: () => dialog.close() }),
                afterClose: () => {
                    this._cancelDialogOpen = false;
                    dialog.destroy();
                }
            });
            dialog.addStyleClass("aamlCancelConfirm");
            dialog.open();
        },

        _cancelCases: async function (contexts, reason) {
            if (this._cancellingCases) { return; }
            this._cancellingCases = true;
            const vm = this.getView().getModel("view");
            vm.setProperty("/busy", true);
            this._syncSelection();
            try {
                const response = await this.callAction("cancelCaseItems", {
                    ids: contexts.map(context => context.getProperty("ID")), reason
                });
                this.notifyMaterialReportChanged("case", {
                    recordIds: contexts.map(context => context.getProperty("ID"))
                });
                const rows = response.value || [];
                const cancelled = rows.filter(row => row.CancellationSucceeded === true).length;
                const failed = rows.length - cancelled;
                const details = rows.map(row => `${row.CaseId || row.ID}: ${row.Status}${row.Message ? ` (${row.Message})` : ""}`);
                const message = `${this.getText("cancelCasesResult", [cancelled, failed])}\n\n${details.join("\n")}`;
                (failed ? MessageBox.warning : MessageBox.success)(message);
                this._clearSelection();
                const binding = this.byId("caseTable").getBinding("items");
                if (binding) binding.refresh();
            } catch (error) {
                this.showError(error);
            } finally {
                vm.setProperty("/busy", false);
                this._syncSelection();
                this._cancellingCases = false;
            }
        },

        _post: async function (ctxs) {
            const vm = this.getView().getModel("view");
            vm.setProperty("/busy", true);
            try {
                const res = await this.callAction("postSelected", { ids: ctxs.map(c => c.getProperty("ID")) });
                this.notifyMaterialReportChanged("case", {
                    recordIds: ctxs.map(context => context.getProperty("ID"))
                });
                const rows = res.value || [];
                const posted = rows.filter(r => r.Status === "Posted").length;
                const failed = rows.length - posted;
                const wasteNeedsAttention = rows.some(row => row.Status === "Posted"
                    && /(?:^|;\s*)Daily waste (?:Error|Incomplete|Blocked|WastePending|NothingToClose):/.test(row.Message || ""));
                const lines = rows.map(r => `${r.CaseId}: ${r.Status}${r.SAPMaterialDocument ? " - " + r.SAPMaterialDocument : ""}${r.Message ? " (" + r.Message + ")" : ""}`);
                const summary = this.getText(wasteNeedsAttention ? "postResultWastePending" : "postResult", [posted, failed]);
                const text = `${summary}\n\n${lines.join("\n")}`;

                if (wasteNeedsAttention) {
                    MessageBox.warning(text, { title: this.getText("postResultWastePendingTitle") });
                } else {
                    (failed ? MessageBox.warning : MessageBox.success)(text);
                }
                this._clearSelection();
                this.byId("caseTable").getBinding("items").refresh();
            } catch (e) {
                this.showError(e);
            } finally {
                vm.setProperty("/busy", false);
            }
        }
    });
});
