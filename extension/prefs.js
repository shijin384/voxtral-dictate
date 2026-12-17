// Preferences window of voxtral-dictate: the Mistral API key and the look
// of the overlay bubble. Open it with: gnome-extensions prefs voxtral-dictate@iles

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Secret from 'gi://Secret';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.voxtral-dictate';

// Same item as `secret-tool store ... service voxtral-dictate`, which is
// what the dictation script reads
const KEYRING_SCHEMA = new Secret.Schema(
    'org.freedesktop.Secret.Generic',
    Secret.SchemaFlags.NONE,
    {service: Secret.SchemaAttributeType.STRING},
);
const KEYRING_ATTRIBUTES = {service: 'voxtral-dictate'};
const KEYRING_LABEL = 'Voxtral API key';

// Servers started by voxtral_dictate.py to keep a local model in memory
function localSocketPath(engine) {
    return GLib.build_filenamev([
        GLib.get_user_runtime_dir(), 'voxtral-dictate', `local-${engine}.sock`,
    ]);
}

// Optional user stylesheet, see extension.js
const CUSTOM_STYLE_PATH = GLib.build_filenamev([
    GLib.get_user_config_dir(), 'voxtral-dictate', 'bubble.css',
]);

const BUBBLE_KEYS = [
    'liquid-glass',
    'custom-style',
    'text-color',
    'background-color',
    'background-opacity',
    'vertical-position',
    'horizontal-position',
];

// Local engine taking over when the API is rate limited or unreachable
const FALLBACK_ENGINE = 'parakeet';

// Same ids as voxtral_dictate.py, every engine but the API runs locally
const ENGINES = [
    {id: 'api', label: 'Mistral API (Voxtral)'},
    {id: 'parakeet', label: 'Parakeet (local, offline)'},
];
const LOCAL_ENGINE_IDS = ENGINES.map(engine => engine.id).filter(id => id !== 'api');

const VERTICAL_POSITIONS = [
    {id: 'top', label: 'Top'},
    {id: 'center', label: 'Center'},
    {id: 'bottom', label: 'Bottom'},
];
const HORIZONTAL_POSITIONS = [
    {id: 'left', label: 'Left'},
    {id: 'center', label: 'Center'},
    {id: 'right', label: 'Right'},
];

export default class VoxtralDictatePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings(SETTINGS_SCHEMA);
        migrateBackgroundAlpha(settings);
        // Keep a reference so the settings signals live as long as the window
        window._settings = settings;

        const page = new Adw.PreferencesPage();
        page.add(createTranscriptionGroup(settings));
        page.add(createApiKeyGroup(window));
        page.add(createBubbleGroup(settings));
        window.add(page);

        // The preview only makes sense while the window is open
        window.connect('close-request', () => {
            settings.set_boolean('show-preview', false);
            return false;
        });
    }
}

function createTranscriptionGroup(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Transcription',
        description: 'Parakeet works offline and costs nothing, it needs setup-local-model.sh once',
    });
    group.add(createChoiceRow({
        settings,
        key: 'transcription-engine',
        title: 'Engine',
        choices: ENGINES,
    }));

    const fallbackRow = new Adw.SwitchRow({
        title: 'Use Parakeet when the API is unavailable',
        subtitle: 'Rate limit reached or no internet: the dictation is transcribed '
            + 'locally instead of failing. Needs setup-local-model.sh',
    });
    settings.bind('local-fallback', fallbackRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(fallbackRow);

    const fallbackKeepLoadedRow = new Adw.SwitchRow({
        title: 'Keep Parakeet in memory for the fallback',
        subtitle: 'Instant fallback, but uses about 1.1 GB of RAM even while the API works. '
            + 'Otherwise the model loads when needed (about 3 s)',
    });
    settings.bind('fallback-keep-loaded', fallbackKeepLoadedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(fallbackKeepLoadedRow);

    const keepLoadedRow = new Adw.SwitchRow({
        title: 'Keep the model in memory',
        subtitle: 'Near instant transcriptions, uses about 1.1 GB of RAM. '
            + 'Otherwise the model loads at each dictation (about 3 s)',
    });
    settings.bind('local-keep-loaded', keepLoadedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(keepLoadedRow);

    const syncLocalOptions = () => {
        const engine = settings.get_string('transcription-engine');
        const isLocal = LOCAL_ENGINE_IDS.includes(engine);
        const hasFallback = !isLocal && settings.get_boolean('local-fallback');
        // Each row only shows in the mode it applies to
        keepLoadedRow.visible = isLocal;
        fallbackRow.visible = !isLocal;
        fallbackKeepLoadedRow.visible = !isLocal;
        fallbackKeepLoadedRow.sensitive = hasFallback;

        // Free the memory right away instead of at the next dictation
        const shouldKeepLoaded = isLocal
            ? settings.get_boolean('local-keep-loaded')
            : hasFallback && settings.get_boolean('fallback-keep-loaded');
        const keptEngine = isLocal ? engine : FALLBACK_ENGINE;
        for (const id of LOCAL_ENGINE_IDS) {
            if (!shouldKeepLoaded || id !== keptEngine) {
                stopLocalServer(id);
            }
        }
    };
    syncLocalOptions();
    for (const key of ['transcription-engine', 'local-keep-loaded', 'local-fallback', 'fallback-keep-loaded']) {
        settings.connect(`changed::${key}`, syncLocalOptions);
    }
    return group;
}

function stopLocalServer(engine) {
    const socketPath = localSocketPath(engine);
    if (!Gio.File.new_for_path(socketPath).query_exists(null)) {
        return;
    }
    try {
        const client = new Gio.SocketClient();
        const connection = client.connect(Gio.UnixSocketAddress.new(socketPath), null);
        connection.get_output_stream().write_all(new TextEncoder().encode('quit\n'), null);
        connection.close(null);
    } catch {
        // Not running anymore, nothing to free
    }
}

// The background transparency used to live in the color itself (rgba). Move
// it to the opacity slider so both settings do not fight each other
function migrateBackgroundAlpha(settings) {
    const rgba = new Gdk.RGBA();
    if (!rgba.parse(settings.get_string('background-color')) || rgba.alpha >= 1) {
        return;
    }
    settings.set_int('background-opacity', Math.round(rgba.alpha * 100));
    rgba.alpha = 1;
    settings.set_string('background-color', rgba.to_string());
}

function createApiKeyGroup(window) {
    const group = new Adw.PreferencesGroup({title: 'Mistral API'});

    const refreshStatus = () => {
        Secret.password_lookup(KEYRING_SCHEMA, KEYRING_ATTRIBUTES, null, (_source, result) => {
            try {
                const hasKey = Secret.password_lookup_finish(result) !== null;
                group.description = hasKey
                    ? 'A key is stored in the GNOME keyring'
                    : 'No key stored yet';
            } catch {
                group.description = 'Could not read the GNOME keyring';
            }
        });
    };

    // The current key is never shown, the row only writes a new one
    const row = new Adw.PasswordEntryRow({
        title: 'New API key',
        show_apply_button: true,
    });
    row.connect('apply', () => {
        const key = row.text.trim();
        if (key === '') {
            return;
        }
        Secret.password_store(
            KEYRING_SCHEMA,
            KEYRING_ATTRIBUTES,
            Secret.COLLECTION_DEFAULT,
            KEYRING_LABEL,
            key,
            null,
            (_source, result) => {
                try {
                    Secret.password_store_finish(result);
                    row.text = '';
                    window.add_toast(new Adw.Toast({title: 'API key saved'}));
                } catch (error) {
                    window.add_toast(new Adw.Toast({title: `Could not save the key: ${error.message}`}));
                }
                refreshStatus();
            },
        );
    });
    group.add(row);

    refreshStatus();
    return group;
}

function createBubbleGroup(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Bubble',
        description: 'Changes apply right away',
    });

    const previewRow = new Adw.SwitchRow({
        title: 'Preview',
        subtitle: 'Show the bubble while this window is open',
    });
    settings.bind('show-preview', previewRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(previewRow);

    const glassRow = new Adw.SwitchRow({
        title: 'Liquid glass (experimental)',
        subtitle: 'Refracts what is behind the bubble. Replaces the style options below',
    });
    settings.bind('liquid-glass', glassRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(glassRow);

    const hasCustomStyleFile = Gio.File.new_for_path(CUSTOM_STYLE_PATH).query_exists(null);
    const customStyleRow = new Adw.SwitchRow({
        title: 'Custom style',
        subtitle: hasCustomStyleFile
            ? `Uses ${CUSTOM_STYLE_PATH} instead of the colors below`
            : `Create ${CUSTOM_STYLE_PATH} to use it`,
    });
    settings.bind('custom-style', customStyleRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(customStyleRow);

    const colorRows = [
        createColorRow({settings, key: 'text-color', title: 'Text color'}),
        createColorRow({settings, key: 'background-color', title: 'Background color'}),
        createOpacityRow(settings),
    ];
    for (const row of colorRows) {
        group.add(row);
    }

    const syncCustomStyle = () => {
        const isGlass = settings.get_boolean('liquid-glass');
        const isCustom = settings.get_boolean('custom-style');
        // Stays usable while on, so a removed file can still be turned off
        customStyleRow.sensitive = !isGlass && (hasCustomStyleFile || isCustom);
        for (const row of colorRows) {
            row.sensitive = !isGlass && !isCustom;
        }
    };
    syncCustomStyle();
    settings.connect('changed::custom-style', syncCustomStyle);
    settings.connect('changed::liquid-glass', syncCustomStyle);
    group.add(createChoiceRow({
        settings,
        key: 'vertical-position',
        title: 'Vertical position',
        choices: VERTICAL_POSITIONS,
    }));
    group.add(createChoiceRow({
        settings,
        key: 'horizontal-position',
        title: 'Horizontal position',
        choices: HORIZONTAL_POSITIONS,
    }));

    const resetButton = new Gtk.Button({label: 'Reset', valign: Gtk.Align.CENTER});
    resetButton.connect('clicked', () => {
        for (const key of BUBBLE_KEYS) {
            settings.reset(key);
        }
    });
    const resetRow = new Adw.ActionRow({title: 'Restore the default look'});
    resetRow.add_suffix(resetButton);
    group.add(resetRow);

    return group;
}

function createColorRow({settings, key, title}) {
    const button = new Gtk.ColorDialogButton({
        // Transparency has its own slider
        dialog: new Gtk.ColorDialog({with_alpha: false}),
        valign: Gtk.Align.CENTER,
    });

    const syncButton = () => {
        const rgba = new Gdk.RGBA();
        if (!rgba.parse(settings.get_string(key))) {
            return;
        }
        if (!rgba.equal(button.rgba)) {
            button.rgba = rgba;
        }
    };
    syncButton();

    button.connect('notify::rgba', () => {
        const value = button.rgba.to_string();
        if (value !== settings.get_string(key)) {
            settings.set_string(key, value);
        }
    });
    // Follows outside changes, like the reset button
    settings.connect(`changed::${key}`, syncButton);

    const row = new Adw.ActionRow({title});
    row.add_suffix(button);
    row.activatable_widget = button;
    return row;
}

function createOpacityRow(settings) {
    const key = 'background-opacity';
    const scale = new Gtk.Scale({
        orientation: Gtk.Orientation.HORIZONTAL,
        adjustment: new Gtk.Adjustment({lower: 0, upper: 100, step_increment: 1, page_increment: 10}),
        digits: 0,
        draw_value: true,
        value_pos: Gtk.PositionType.RIGHT,
        hexpand: true,
        valign: Gtk.Align.CENTER,
    });
    scale.set_format_value_func((_scale, value) => `${Math.round(value)} %`);

    const syncScale = () => {
        const value = settings.get_int(key);
        if (Math.round(scale.get_value()) !== value) {
            scale.set_value(value);
        }
    };
    syncScale();

    scale.connect('value-changed', () => {
        const value = Math.round(scale.get_value());
        if (value !== settings.get_int(key)) {
            settings.set_int(key, value);
        }
    });
    settings.connect(`changed::${key}`, syncScale);

    const row = new Adw.ActionRow({
        title: 'Background opacity',
        subtitle: 'The text stays fully visible',
    });
    row.add_suffix(scale);
    return row;
}

function createChoiceRow({settings, key, title, choices}) {
    const ids = choices.map(choice => choice.id);
    const row = new Adw.ComboRow({
        title,
        model: Gtk.StringList.new(choices.map(choice => choice.label)),
    });

    const syncRow = () => {
        const index = ids.indexOf(settings.get_string(key));
        if (index !== -1 && index !== row.selected) {
            row.selected = index;
        }
    };
    syncRow();

    row.connect('notify::selected', () => {
        const id = ids[row.selected];
        if (id !== settings.get_string(key)) {
            settings.set_string(key, id);
        }
    });
    settings.connect(`changed::${key}`, syncRow);
    return row;
}
