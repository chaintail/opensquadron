package com.opensquadron.app.push

import android.content.Context
import android.util.AtomicFile
import com.opensquadron.app.feature.settings.EndpointPair
import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PushType

data class PushRecipient(val member: Address, val squadrons: Set<Address>, val events: Set<PushType>)

internal data class AlertScope(val member: Address, val multisig: Address, val endpoints: EndpointPair)

internal val registrationId = Regex("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")
internal val targetDigest = Regex("[a-f0-9]{64}")
internal fun digest(text: String) = MessageDigest.getInstance("SHA-256")
    .digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

/** Null ID means a request might have reached the server but we lack its response. */
internal data class AlertTarget(val id: String?, val events: Set<PushType>)

internal data class AlertRegistration(
    val project: String = "",
    val desired: Set<PushType> = emptySet(),
    val targets: Map<String, AlertTarget> = emptyMap(),
) {
    val removing get() = desired.isEmpty() && targets.isNotEmpty()
    fun current(projectKey: String?, hash: String?): Boolean =
        projectKey != null && projectKey == project && hash != null && desired.isNotEmpty() && targets.size == 1 &&
            targets[hash]?.let { it.id != null && it.events == desired } == true

    fun permitted(projectKey: String?): Set<PushType> {
        if (projectKey == null || projectKey != project) return emptySet()
        return targets.values.filter { it.id != null }.flatMap { it.events }.toSet().intersect(desired)
    }
}

internal interface AlertJournal {
    fun read(scope: AlertScope): AlertRegistration
    fun write(scope: AlertScope, value: AlertRegistration)
}

/** Excluded from backup. One journal per member and squadron, never an FCM token or sign-in. */
internal class DeviceJournal(context: Context) : AlertJournal {
    private val root = context.applicationContext.noBackupFilesDir

    private fun file(scope: AlertScope): AtomicFile {
        val key = digest("alerts-v1/${scope.member.value}/${scope.multisig.value}")
        return AtomicFile(File(root, "alerts-$key.json"))
    }

    private fun events(element: JsonElement) = element.jsonArray.map {
        requireNotNull(parsePushType(it.jsonPrimitive.content))
    }.toSet()

    private fun eventList(events: Set<PushType>) = JsonArray(events.map { JsonPrimitive(it.wireName()) })

    @Synchronized
    override fun read(scope: AlertScope): AlertRegistration {
        val source = file(scope)
        val bytes = try { source.readFully() } catch (_: FileNotFoundException) {
            check(!source.baseFile.exists())
            return AlertRegistration()
        }
        val data = Json.parseToJsonElement(String(bytes, Charsets.UTF_8)).jsonObject
        val project = data.getValue("project").jsonPrimitive.content
        require(project.isEmpty() || targetDigest.matches(project))
        val desired = events(data.getValue("desired"))
        val targets = data.getValue("targets").jsonObject.mapValues { (hash, item) ->
            require(targetDigest.matches(hash))
            val record = item.jsonObject
            val id = record["id"]?.jsonPrimitive?.content
            require(id == null || registrationId.matches(id))
            AlertTarget(id, events(record.getValue("events")))
        }
        return AlertRegistration(project, desired, targets)
    }

    @Synchronized
    override fun write(scope: AlertScope, value: AlertRegistration) {
        val data = buildJsonObject {
            put("project", value.project)
            put("desired", eventList(value.desired))
            put("targets", buildJsonObject {
                value.targets.forEach { (hash, target) ->
                    put(hash, buildJsonObject {
                        target.id?.let { put("id", it) }
                        put("events", eventList(target.events))
                    })
                }
            })
        }
        val source = file(scope)
        val stream = source.startWrite()
        try {
            stream.write(data.toString().toByteArray())
            source.finishWrite(stream)
        } catch (failure: Exception) {
            source.failWrite(stream)
            throw failure
        }
        check(read(scope) == value)
    }
}
