#!/usr/bin/env python3
"""Genera il Comando Rapido iPhone "Invia alla cornice" (non firmato).

Nel file non c'e' nessun segreto: il codice di condivisione lo chiede iOS all'importazione
(domanda di importazione sull'azione Testo). Firmare poi con:
    shortcuts sign --mode anyone -i Invia-alla-cornice.unsigned.shortcut -o public/Invia-alla-cornice.shortcut
"""
import plistlib
import sys
import uuid

URL = "https://labs.giuseppelupo.net/cornice/api/share?caption="
MSG_PARAM = "&message="
OBJ = "￼"  # segnaposto delle variabili nelle stringhe dei Comandi Rapidi


def uid():
    return str(uuid.uuid4()).upper()


def var(out_uuid, name):
    return {"Value": {"Type": "ActionOutput", "OutputUUID": out_uuid, "OutputName": name},
            "WFSerializationType": "WFTextTokenAttachment"}


def text(s, attachments=None):
    v = {"string": s}
    if attachments:
        v["attachmentsByRange"] = attachments
    return {"Value": v, "WFSerializationType": "WFTextTokenString"}


def att(out_uuid, name):
    return {"Type": "ActionOutput", "OutputUUID": out_uuid, "OutputName": name}


u_token, u_ask, u_enc, u_jpg, u_post = uid(), uid(), uid(), uid(), uid()
u_msg, u_msgenc = uid(), uid()

actions = [
    # codice di condivisione (compilato dalla domanda di importazione)
    {"WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
     "WFWorkflowActionParameters": {"UUID": u_token, "WFTextActionText": ""}},
    # messaggio in sovraimpressione, facoltativo
    {"WFWorkflowActionIdentifier": "is.workflow.actions.ask",
     "WFWorkflowActionParameters": {"UUID": u_msg, "WFInputType": "Text",
                                    "WFAskActionPrompt": "Messaggio da scrivere sulla foto (facoltativo)",
                                    "WFAskActionDefaultAnswer": ""}},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.urlencode",
     "WFWorkflowActionParameters": {"UUID": u_msgenc, "WFInput": var(u_msg, "Testo fornito"), "WFEncodeMode": "Encode"}},
    # didascalia facoltativa
    {"WFWorkflowActionIdentifier": "is.workflow.actions.ask",
     "WFWorkflowActionParameters": {"UUID": u_ask, "WFInputType": "Text",
                                    "WFAskActionPrompt": "Didascalia (facoltativa: vuota = luogo e data della foto)",
                                    "WFAskActionDefaultAnswer": ""}},
    # codifica per l'URL
    {"WFWorkflowActionIdentifier": "is.workflow.actions.urlencode",
     "WFWorkflowActionParameters": {"UUID": u_enc, "WFInput": var(u_ask, "Testo fornito"), "WFEncodeMode": "Encode"}},
    # HEIC -> JPEG mantenendo i metadati (data e GPS servono alla didascalia automatica)
    {"WFWorkflowActionIdentifier": "is.workflow.actions.image.convert",
     "WFWorkflowActionParameters": {"UUID": u_jpg,
                                    "WFInput": {"Value": {"Type": "ExtensionInput"}, "WFSerializationType": "WFTextTokenAttachment"},
                                    "WFImageFormat": "JPEG", "WFImageCompressionQuality": 0.85,
                                    "WFImagePreserveMetadata": True}},
    # invio
    {"WFWorkflowActionIdentifier": "is.workflow.actions.downloadurl",
     "WFWorkflowActionParameters": {
         "UUID": u_post,
         "WFURL": text(URL + OBJ + MSG_PARAM + OBJ, {
             "{%d, 1}" % len(URL): att(u_enc, "Testo codificato"),
             "{%d, 1}" % (len(URL) + 1 + len(MSG_PARAM)): att(u_msgenc, "Testo codificato"),
         }),
         "WFHTTPMethod": "POST",
         "ShowHeaders": True,
         "WFHTTPHeaders": {"Value": {"WFDictionaryFieldValueItems": [{
             "WFItemType": 0,
             "WFKey": text("Authorization"),
             "WFValue": text("Bearer " + OBJ, {"{7, 1}": att(u_token, "Testo")}),
         }]}, "WFSerializationType": "WFDictionaryFieldValue"},
         "WFHTTPBodyType": "File",
         "WFRequestVariable": var(u_jpg, "Immagine convertita"),
     }},
    # esito
    {"WFWorkflowActionIdentifier": "is.workflow.actions.notification",
     "WFWorkflowActionParameters": {"WFNotificationActionTitle": "Cornice",
                                    "WFNotificationActionBody": text(OBJ, {"{0, 1}": att(u_post, "Contenuti dell'URL")})}},
]

shortcut = {
    "WFWorkflowClientVersion": "2605.0.5",
    "WFWorkflowMinimumClientVersion": 900,
    "WFWorkflowMinimumClientVersionString": "900",
    "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4282601983, "WFWorkflowIconGlyphNumber": 59511},
    "WFWorkflowTypes": ["ActionExtension"],
    "WFWorkflowInputContentItemClasses": ["WFImageContentItem"],
    "WFWorkflowHasShortcutInputVariables": True,
    "WFWorkflowImportQuestions": [{
        "ActionIndex": 0,
        "Category": "Parameter",
        "ParameterKey": "WFTextActionText",
        "Text": "Incolla il codice di condivisione che trovi sulla pagina della cornice (labs.giuseppelupo.net/cornice → Invia dalla galleria).",
        "DefaultValue": "",
    }],
    "WFWorkflowActions": actions,
}

out = sys.argv[1] if len(sys.argv) > 1 else "Invia-alla-cornice.unsigned.shortcut"
with open(out, "wb") as f:
    plistlib.dump(shortcut, f, fmt=plistlib.FMT_BINARY)
print(out)
