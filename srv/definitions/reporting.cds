using {aaml.mc as db} from '../../db/schema';

extend service MaterialConsumptionService {

    @readonly
    entity HospitalModalities        as
        projection on db.HospitalModalityMap {
            key ID,
                Hospital,
                Modality,
                CostCenter,
                Plant,
                StorageLocation
        }
        where
            Active = true;


    @readonly
    @cds.redirection.target
    entity ConsumptionHistory        as
        projection on db.ConsumptionRequests {
            ID,
            CaseId,
            ServiceDate,
            Equipment,
            Hospital,
            Modality,
            Material,
            MaterialDescription,
            MaterialClass,
            PostingScenario,
            PostingCategory,
            Quantity,
            EntryUnit,
            ActualMci,
            MaximumMciPerVial,
            CalculatedVials,
            Batch,
            Status,
            ErrorMessage,
            DailyCloseId,
            SAPMaterialDocument,
            SAPMaterialDocumentYear,
            SAPMaterialDocumentItem,
            modifiedAt,
            modifiedBy
        };


    // One row per case-consumption request or Shared Nursing material item.
    // The report is flattened here so both posting flows can use the same table.
    @readonly
    entity MaterialConsumptionReport as
            select from db.ConsumptionRequests as caseRow {
                key caseRow.ID                      as ID,
                    cast(
                        'Case Consumption' as String(30)
                    )                               as Source,
                    caseRow.CaseId                  as CaseId,
                    caseRow.SourceRecordId          as SourceRecordId,
                    cast('' as String(20))           as TransactionNo,
                    caseRow.ServiceDate             as ServiceDate,
                    caseRow.Equipment               as Equipment,
                    caseRow.Hospital.Code           as Hospital,
                    caseRow.Modality.Code           as Modality,
                    caseRow.ProcedureCode           as ProcedureCode,
                    caseRow.RISMaterialCode         as RISMaterialCode,
                    caseRow.Quantity                as RISQuantity,
                    caseRow.EntryUnit               as RISEntryUnit,
                    caseRow.Material                as Material,
                    caseRow.MaterialDescription     as MaterialDescription,
                    cast(caseRow.SAPProductType as String(20)) as ProductType,
                    cast(
                        caseRow.MaterialClass as String(20)
                    )                               as MaterialClass,
                    cast(caseRow.NuclearModel as String(20)) as NuclearModel,
                    caseRow.ActualMci                as ActualMci,
                    caseRow.MaximumMciPerVial        as MaximumMciPerVial,
                    caseRow.CalculatedVials          as CalculatedVials,
                    caseRow.EstimatedWaste           as EstimatedWaste,
                    cast(
                        coalesce(
                            caseRow.PostingQuantity, caseRow.CalculatedVials, caseRow.Quantity
                        ) as Decimal(15, 3)
                    )                               as ConsumptionQuantity,
                    cast(
                        coalesce(
                            caseRow.PostingUnit, caseRow.EntryUnit
                        ) as String(10)
                    )                               as ConsumptionUnit,
                    caseRow.Batch                   as Batch,
                    caseRow.BatchSource             as BatchSource,
                    caseRow.BatchDetails            as BatchDetails,
                    caseRow.BatchExpiryDetails      as BatchExpiryDetails,
                    cast('' as LargeString)          as BatchAllocationsJson,
                    cast(caseRow.PostingScenario as String(20)) as PostingScenario,
                    cast(caseRow.PostingCategory as String(20)) as PostingCategory,
                    cast(
                        caseRow.Status as String(20)
                    )                               as Status,
                    cast(
                        caseRow.ErrorMessage as String(500)
                    )                               as ErrorMessage,
                    caseRow.SAPMaterialDocument     as SAPMaterialDocument,
                    caseRow.SAPMaterialDocumentYear as SAPMaterialDocumentYear,
                    caseRow.SAPMaterialDocumentItem as SAPMaterialDocumentItem,
                    caseRow.SAPPostingDate          as SAPPostingDate,
                    caseRow.DailyCloseId            as DailyCloseId,
                    caseRow.CostCenter              as CostCenter,
                    cast('' as String(20))           as ProfitCenter,
                    caseRow.Plant                   as Plant,
                    caseRow.StorageLocation         as StorageLocation,
                    caseRow.modifiedAt              as UpdatedAt,
                    caseRow.modifiedBy              as UpdatedBy
            }
        union all
            select from db.SharedConsumptionItems as sharedItem {
                key sharedItem.ID                             as ID,
                    cast(
                        'Shared Nursing' as String(30)
                    )                                         as Source,
                    cast(
                        '' as String(40)
                    )                                         as CaseId,
                    cast(sharedItem.ID as String(80))        as SourceRecordId,
                    sharedItem.Parent.TransactionNo          as TransactionNo,
                    sharedItem.Parent.PostingDate             as ServiceDate,
                    sharedItem.Parent.Hospital.Code           as Hospital,
                    sharedItem.Parent.Modality.Code           as Modality,
                    cast('' as String(40))                    as ProcedureCode,
                    cast('' as String(40))                    as Equipment,
                    cast('' as String(40))                    as RISMaterialCode,
                    cast(null as Decimal(15, 3))               as RISQuantity,
                    cast('' as String(10))                     as RISEntryUnit,
                    sharedItem.Material                       as Material,
                    sharedItem.MaterialDescription            as MaterialDescription,
                    cast(sharedItem.ProductType as String(20)) as ProductType,
                    cast(
                        'NursingShared' as String(20)
                    )                                         as MaterialClass,
                    cast('' as String(20))                    as NuclearModel,
                    cast(null as Decimal(15, 3))               as ActualMci,
                    cast(null as Decimal(15, 3))               as MaximumMciPerVial,
                    cast(null as Decimal(15, 3))               as CalculatedVials,
                    cast(null as Decimal(15, 3))               as EstimatedWaste,
                    sharedItem.Quantity                       as ConsumptionQuantity,
                    sharedItem.BUOM                           as ConsumptionUnit,
                    cast(
                        '' as String(60)
                    )                                         as Batch,
                    cast('' as String(20))                    as BatchSource,
                    cast('' as String(1000))                  as BatchDetails,
                    cast('' as String(1000))                  as BatchExpiryDetails,
                    sharedItem.BatchAllocationsJson           as BatchAllocationsJson,
                    cast('NursingShared' as String(20))       as PostingScenario,
                    cast(null as String(20))                  as PostingCategory,
                    cast(
                        sharedItem.Status as String(20)
                    )                                         as Status,
                    cast(
                        coalesce(
                            sharedItem.Message, sharedItem.Parent.ErrorMessage
                        ) as String(500)
                    )                                         as ErrorMessage,
                    coalesce(
                        sharedItem.SAPMaterialDocument,
                        sharedItem.Parent.SAPMaterialDocument
                    )                                         as SAPMaterialDocument,
                    coalesce(
                        sharedItem.SAPMaterialDocumentYear,
                        sharedItem.Parent.SAPMaterialDocumentYear
                    )                                         as SAPMaterialDocumentYear,
                    sharedItem.SAPMaterialDocumentItem        as SAPMaterialDocumentItem,
                    cast(null as Date)                        as SAPPostingDate,
                    cast(null as UUID)                        as DailyCloseId,
                    sharedItem.Parent.CostCenter              as CostCenter,
                    sharedItem.Parent.ProfitCenter             as ProfitCenter,
                    sharedItem.Parent.Plant                   as Plant,
                    sharedItem.Parent.StorageLocation         as StorageLocation,
                    sharedItem.Parent.modifiedAt              as UpdatedAt,
                    sharedItem.Parent.modifiedBy              as UpdatedBy
            };

    type SapMaterialDocumentItem {
        MaterialDocumentYear       : String(4);
        MaterialDocument           : String(10);
        MaterialDocumentItem       : String(6);
        PostingDate                : Date;
        DocumentDate               : Date;
        CreationDate               : Date;
        CreatedByUser              : String(20);
        MaterialDocumentHeaderText : String(25);
        Material                   : String(40);
        MaterialDescription        : String(80);
        ProductType                : String(10);
        CaseId                     : String(40);
        ScanType                   : String(40);
        ScanTypeDescription        : String(255);
        Plant                      : String(10);
        StorageLocation            : String(10);
        GoodsMovementType          : String(10);
        Batch                      : String(40);
        QuantityInBaseUnit         : Decimal(15, 3);
        EntryUnit                  : String(10);
        CostCenter                 : String(20);
        ProfitCenter               : String(20);
        GoodsMovementIsCancelled   : Boolean;
        ReversalDocument           : String(10);
        ReversalDocumentYear       : String(4);
        ReversalDocumentItem       : String(6);
        ReversalPostingDate        : Date;
        ReversalCreatedByUser      : String(20);
    }

    type SapHospitalModalityOption {
        Hospital : String(40);
        Modality : String(40);
    }

    function readSapMaterialDocumentItems(fromDate: Date,
                                          toDate: Date,
                                          plant: String,
                                          material: String,
                                          movementType: String) returns many SapMaterialDocumentItem;

    function readSapMaterialDocumentItemsByReferences(documentReferences: LargeString)
                                          returns many SapMaterialDocumentItem;

    function readSapCaseDocumentScanTypes(documentReferences: LargeString)
                                          returns many SapMaterialDocumentItem;

    function readSapSharedNursingItems(postingDate: Date)       returns many SapMaterialDocumentItem;

    function readSapHospitalModalityOptions()                   returns many SapHospitalModalityOption;


    @readonly
    entity SAPDocumentResults        as projection on db.PostingLogs;

    @readonly
    entity CaseItemCancellationReport as projection on db.CaseItemCancellations;

    @readonly
    entity SharedItemCancellationReport as projection on db.SharedItemCancellations;

    @readonly
    entity DocumentCancellationReport as projection on db.DocumentCancellations;


    @readonly
    entity ConsumptionErrors         as
        projection on db.ConsumptionRequests {
            ID,
            CaseId,
            SourceRecordId,
            ServiceDate,
            Hospital,
            Modality,
            Material,
            MaterialClass,
            Status,
            ErrorMessage,
            ActualMci,
            Quantity,
            EntryUnit
        }
        where
            Status in (
                'Blocked', 'NeedsCorrection'
            );
}
