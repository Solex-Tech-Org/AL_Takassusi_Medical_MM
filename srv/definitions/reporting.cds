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
                    caseRow.ServiceDate             as ServiceDate,
                    caseRow.Hospital.Code           as Hospital,
                    caseRow.Modality.Code           as Modality,
                    caseRow.Material                as Material,
                    caseRow.MaterialDescription     as MaterialDescription,
                    cast(
                        caseRow.MaterialClass as String(20)
                    )                               as MaterialClass,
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
                    cast(
                        caseRow.Status as String(20)
                    )                               as Status,
                    cast(
                        caseRow.ErrorMessage as String(500)
                    )                               as ErrorMessage,
                    caseRow.SAPMaterialDocument     as SAPMaterialDocument,
                    caseRow.SAPMaterialDocumentYear as SAPMaterialDocumentYear,
                    caseRow.SAPMaterialDocumentItem as SAPMaterialDocumentItem,
                    caseRow.CostCenter              as CostCenter,
                    caseRow.Plant                   as Plant,
                    caseRow.StorageLocation         as StorageLocation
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
                    sharedItem.Parent.PostingDate             as ServiceDate,
                    sharedItem.Parent.Hospital.Code           as Hospital,
                    sharedItem.Parent.Modality.Code           as Modality,
                    sharedItem.Material                       as Material,
                    sharedItem.MaterialDescription            as MaterialDescription,
                    cast(
                        'NursingShared' as String(20)
                    )                                         as MaterialClass,
                    sharedItem.Quantity                       as ConsumptionQuantity,
                    sharedItem.BUOM                           as ConsumptionUnit,
                    cast(
                        '' as String(60)
                    )                                         as Batch,
                    cast(
                        sharedItem.Parent.Status as String(20)
                    )                                         as Status,
                    cast(
                        coalesce(
                            sharedItem.Message, sharedItem.Parent.ErrorMessage
                        ) as String(500)
                    )                                         as ErrorMessage,
                    sharedItem.Parent.SAPMaterialDocument     as SAPMaterialDocument,
                    sharedItem.Parent.SAPMaterialDocumentYear as SAPMaterialDocumentYear,
                    sharedItem.SAPMaterialDocumentItem        as SAPMaterialDocumentItem,
                    sharedItem.Parent.CostCenter              as CostCenter,
                    sharedItem.Parent.Plant                   as Plant,
                    sharedItem.Parent.StorageLocation         as StorageLocation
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
        Plant                      : String(10);
        StorageLocation            : String(10);
        GoodsMovementType          : String(10);
        Batch                      : String(40);
        QuantityInBaseUnit         : Decimal(15, 3);
        EntryUnit                  : String(10);
        CostCenter                 : String(20);
        ProfitCenter               : String(20);
        GoodsMovementIsCancelled   : Boolean;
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

    function readSapSharedNursingItems(postingDate: Date)       returns many SapMaterialDocumentItem;

    function readSapHospitalModalityOptions()                   returns many SapHospitalModalityOption;


    @readonly
    entity SAPDocumentResults        as projection on db.PostingLogs;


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
